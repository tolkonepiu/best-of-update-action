import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import test from 'node:test'
import { z } from 'zod'
import { HttpClient, RateLimitError, type Clock } from '../src/http.ts'
import { pypiDefinition } from '../src/providers/pypi.ts'
import { createProviderContext } from '../src/providers/index.ts'

class VirtualClock implements Clock {
  time = Date.parse('2026-12-03T00:00:00Z')
  private sleepers: { at: number; resolve: () => void }[] = []
  now = () => this.time
  random = () => 0.5
  sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      signal?.throwIfAborted()
      const sleeper = {
        at: this.time + ms,
        resolve: () => {
          signal?.removeEventListener('abort', abort)
          resolve()
        }
      }
      const abort = () => {
        this.sleepers = this.sleepers.filter((item) => item !== sleeper)
        reject(signal?.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.sleepers.push(sleeper)
    })
  async advance(ms: number) {
    this.time += ms
    const ready = this.sleepers.filter(({ at }) => at <= this.time)
    this.sleepers = this.sleepers.filter(({ at }) => at > this.time)
    for (const { resolve } of ready) resolve()
    await flush()
  }
}

async function flush() {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

const schema = z.object({ downloads: z.number().nonnegative() })
const url = 'https://registry.npmjs.org/example'

test('HTTP JSON boundary parses once and prohibits redirects', async () => {
  let parses = 0
  const parsedSchema = schema.transform((data) => {
    parses++
    return data.downloads
  })
  const http = new HttpClient({
    fetch: async (_input, init) => {
      assert.equal(init?.redirect, 'error')
      assert.ok(init.signal)
      return Response.json({ downloads: 0 })
    }
  })
  assert.equal(await http.getJson(url, parsedSchema), 0)
  assert.equal(parses, 1)
})

test('HTTP rejects credentials and non-HTTP protocols without exposing the URL', async () => {
  const http = new HttpClient({
    fetch: async () => {
      throw new Error('must not fetch')
    }
  })
  for (const address of [
    'https://secret:secret@registry.npmjs.org/secret',
    'file:///secret'
  ]) {
    await assert.rejects(http.getJson(address, schema), (error) => {
      assert.match(String(error), /Invalid metadata URL/)
      assert.doesNotMatch(String(error), /secret/)
      return true
    })
  }
})

test('run cancellation aborts active transport and stops queued starts and backoff', async () => {
  const controller = new AbortController()
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    signal: controller.signal,
    clock,
    fetch: async () => {
      calls++
      return new Response(null, {
        status: 429,
        headers: { 'retry-after': '60' }
      })
    }
  })
  const first = assert.rejects(http.getJson(url, schema), /cancelled/)
  const second = assert.rejects(
    http.getJson(`${url}/queued`, schema),
    /cancelled/
  )
  await flush()
  controller.abort(new Error('cancelled'))
  await Promise.all([first, second])
  await clock.advance(60_000)
  await assert.rejects(http.getJson(`${url}/later`, schema), /cancelled/)
  assert.equal(calls, 1)
})

test('native deadline timer is destroyed when the request settles', async () => {
  for (const status of [200, 400]) {
    let deadlineTimer: number | undefined
    let destroyed = false
    const hook = createHook({
      init(id, type) {
        // The deadline is scheduled synchronously before the fetch timeout.
        if (type === 'Timeout' && deadlineTimer === undefined)
          deadlineTimer = id
      },
      destroy(id) {
        if (id === deadlineTimer) destroyed = true
      }
    })
    const http = new HttpClient({
      fetch: async () => Response.json({ downloads: 3 }, { status })
    })
    hook.enable()
    try {
      const request = http.getJson(url, schema)
      if (status === 200) {
        assert.deepEqual(await request, { downloads: 3 })
        assert.deepEqual(await http.getJson(url, schema), { downloads: 3 })
      } else {
        await assert.rejects(request, /400/)
      }
      assert.notEqual(deadlineTimer, undefined)
      // Allow async_hooks to deliver destruction after the abort microtasks.
      for (let i = 0; i < 2; i++)
        await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(destroyed, true)
    } finally {
      hook.disable()
    }
  }
})

test('late virtual deadline cannot abort a completed cached request', async () => {
  const clock = new VirtualClock()
  let signal: AbortSignal | undefined
  let calls = 0
  const http = new HttpClient({
    clock,
    fetch: async (_input, init) => {
      calls++
      signal = init?.signal ?? undefined
      return Response.json({ downloads: 3 })
    }
  })
  assert.deepEqual(await http.getJson(url, schema), { downloads: 3 })
  assert.ok(signal)
  await clock.advance(300_001)
  assert.equal(signal.aborted, false)
  assert.deepEqual(await http.getJson(url, schema), { downloads: 3 })
  assert.equal(calls, 1)
  await new Promise<void>((resolve) => setImmediate(resolve))
})

test('HTTP rejects malformed JSON without echoing response body', async () => {
  const http = new HttpClient({
    fetch: async () => new Response('private malformed body {')
  })
  await assert.rejects(http.getJson(url, schema), (error) => {
    assert.match(String(error), /Invalid metadata JSON/)
    assert.match(
      String(error),
      /operation=GET registry.npmjs.org, attempts=1, status=200, contentType=text\/plain/
    )
    assert.doesNotMatch(String(error), /private malformed body/)
    assert.ok(error instanceof Error && error.cause instanceof SyntaxError)
    return true
  })
})

test('context cancellation reaches the shared HTTP client before any request starts', async () => {
  const controller = new AbortController()
  let calls = 0
  const context = createProviderContext(
    '',
    {
      fetch: async () => {
        calls++
        return Response.json({ downloads: 1 })
      }
    },
    new Date(),
    controller.signal
  )
  controller.abort(new Error('cancelled context'))
  await assert.rejects(context.http.getJson(url, schema), /cancelled context/)
  assert.equal(calls, 0)
})

test('HTTP retries transient 503 only within configured bound and Retry-After budget', async () => {
  let calls = 0
  const recovered = new HttpClient({
    retries: 1,
    fetch: async () => {
      calls++
      return calls === 1
        ? new Response(null, { status: 503, headers: { 'retry-after': '0' } })
        : Response.json({ downloads: 2 })
    }
  })
  assert.deepEqual(await recovered.getJson(url, schema), { downloads: 2 })
  assert.equal(calls, 2)
  calls = 0
  const exhausted = new HttpClient({
    retries: 1,
    fetch: async () => {
      calls++
      return new Response(null, {
        status: 503,
        headers: { 'retry-after': '60' }
      })
    }
  })
  await assert.rejects(exhausted.getJson(url, schema), /503/)
  assert.equal(calls, 1)
})

test('identical URLs share raw JSON once but apply every consumer schema', async () => {
  let calls = 0
  let parses = 0
  const response = Response.json({ downloads: 7 })
  const json = response.json.bind(response)
  Object.defineProperty(response, 'json', {
    value: async () => {
      parses++
      return json()
    }
  })
  const http = new HttpClient({
    fetch: async () => {
      calls++
      return response
    }
  })
  assert.deepEqual(
    await Promise.all([
      http.getJson(url, schema),
      http.getJson(
        url,
        schema.transform((value) => value.downloads * 2)
      )
    ]),
    [{ downloads: 7 }, 14]
  )
  assert.equal(
    await http.getJson(
      url,
      schema.transform((value) => value.downloads)
    ),
    7
  )
  assert.equal(calls, 1)
  assert.equal(parses, 1)
  await assert.rejects(http.getJson(url, z.string()), (error) => {
    assert.match(String(error), /Invalid registry.*attempts=1, status=200/)
    assert.match(
      String(error),
      /root=object; issue1:invalid_type expected=string actual=object/
    )
    return true
  })
  assert.equal(calls, 1)
  assert.equal(parses, 1)
})

test('fatal HTTP schema diagnostics retain safe response context and actual kinds', async () => {
  for (const [raw, actual] of [
    [null, 'null'],
    [[], 'array'],
    ['secret_body', 'string'],
    [{}, 'undefined'],
    [{ downloads: 'secret_body' }, 'string']
  ] as const) {
    const http = new HttpClient({
      fetch: async () =>
        Response.json(raw, {
          headers: {
            'content-type': 'application/json; secret=secret_header',
            'x-github-request-id': 'E7DE:23BEA6:E4643:17AA5B:6B114E44',
            authorization: 'secret_header',
            'set-cookie': 'secret_header',
            link: 'https://secret_header'
          }
        })
    })
    await assert.rejects(
      http.getJson(
        'https://registry.npmjs.org/secret_path?secret_query#secret_fragment',
        schema
      ),
      (error) => {
        const message = String(error)
        assert.match(
          message,
          /operation=GET registry.npmjs.org, attempts=1, status=200, contentType=application\/json/
        )
        assert.match(message, /requestId=E7DE:23BEA6:E4643:17AA5B:6B114E44/)
        assert.match(message, new RegExp(`actual=${actual}`))
        assert.match(message, /expected=(object|number)/)
        assert.doesNotMatch(message, /secret_|downloads/)
        return true
      }
    )
  }
})

test('fatal HTTP errors include attempts and safe metadata, never network causes or URLs', async () => {
  let calls = 0
  const http = new HttpClient({
    retries: 1,
    fetch: async () => {
      calls++
      return new Response('secret_body', {
        status: 502,
        headers: {
          'retry-after': '0',
          'content-type': 'text/html; token=secret_header',
          'x-github-request-id': 'ABCD:1234',
          'content-length': '11'
        }
      })
    }
  })
  await assert.rejects(http.getJson(url, schema), (error) => {
    assert.match(
      String(error),
      /Metadata HTTP 502.*attempts=2, status=502, contentType=text\/html, requestId=ABCD:1234, contentLength=11/
    )
    assert.doesNotMatch(String(error), /secret_/)
    return true
  })
  assert.equal(calls, 2)
  const network = new HttpClient({
    fetch: async () => {
      throw new Error('secret_cause https://secret_url')
    }
  })
  await assert.rejects(
    network.getJson(
      'https://registry.npmjs.org/secret_path?secret_query',
      schema
    ),
    (error) => {
      assert.match(
        String(error),
        /Metadata request failed.*operation=GET registry.npmjs.org, attempts=1; failure=network\/timeout/
      )
      assert.doesNotMatch(String(error), /secret_/)
      assert.ok(error instanceof Error && error.cause instanceof Error)
      assert.equal(error.cause.message, 'secret_cause https://secret_url')
      return true
    }
  )
})

for (const host of ['registry.npmjs.org', 'pypistats.org', 'crates.io']) {
  for (const header of ['65', 'Thu, 03 Dec 2026 00:01:05 GMT']) {
    test(`${host} recovers after long numeric/date Retry-After: ${header}`, async () => {
      const clock = new VirtualClock()
      let calls = 0
      const http = new HttpClient({
        clock,
        fetch: async () =>
          ++calls === 1
            ? new Response('private rate-limit body', {
                status: 429,
                headers: { 'retry-after': header }
              })
            : Response.json({ downloads: 17 })
      })
      const result = http.getJson(`https://${host}/package`, schema)
      await flush()
      assert.equal(calls, 1)
      await clock.advance(64_999)
      assert.equal(calls, 1)
      await clock.advance(1)
      assert.deepEqual(await result, { downloads: 17 })
    })
  }
}

test('same-origin queue shares cooldown, different origin proceeds, and arrival is paced', async () => {
  const clock = new VirtualClock()
  const calls: string[] = []
  const http = new HttpClient({
    clock,
    fetch: async (input) => {
      const path = String(input)
      calls.push(path)
      return calls.length === 1
        ? new Response(null, { status: 429, headers: { 'retry-after': '5' } })
        : Response.json({ downloads: 9 })
    }
  })
  const first = http.getJson('https://pypistats.org/a', schema, {
    minimumIntervalMs: 1000
  })
  const second = http.getJson('https://pypistats.org/b', schema)
  const other = http.getJson('https://crates.io/c', schema)
  await flush()
  assert.equal(calls.length, 2)
  assert.deepEqual(await other, { downloads: 9 })
  await clock.advance(4999)
  assert.equal(calls.length, 2)
  await clock.advance(1)
  assert.deepEqual(await first, { downloads: 9 })
  assert.equal(calls.length, 3)
  await clock.advance(1000)
  assert.deepEqual(await second, { downloads: 9 })
  assert.equal(calls.length, 4)
})

test('origin pacing is host-independent, persistent, and never weakened', async () => {
  const clock = new VirtualClock()
  const starts: number[] = []
  const http = new HttpClient({
    clock,
    fetch: async () => {
      starts.push(clock.now())
      return Response.json({ downloads: 9 })
    }
  })
  await http.getJson(url, schema, { minimumIntervalMs: 1000 })
  const second = http.getJson(`${url}/second`, schema)
  await flush()
  await clock.advance(999)
  assert.equal(starts.length, 1)
  await clock.advance(1)
  await second
  const third = http.getJson(`${url}/third`, schema, { minimumIntervalMs: 1 })
  await flush()
  await clock.advance(999)
  assert.equal(starts.length, 2)
  await clock.advance(1)
  await third
  assert.deepEqual(starts, [
    clock.now() - 2000,
    clock.now() - 1000,
    clock.now()
  ])
})

test('deduplicated inflight and cached callers still strengthen origin pacing', async () => {
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    clock,
    fetch: async () => {
      calls++
      return Response.json({ downloads: 9 })
    }
  })
  const first = http.getJson(url, schema)
  const duplicate = http.getJson(url, schema, { minimumIntervalMs: 1000 })
  await Promise.all([first, duplicate])
  assert.equal(calls, 1)
  await http.getJson(url, schema, { minimumIntervalMs: 2000 })
  const second = http.getJson(`${url}/second`, schema)
  await flush()
  await clock.advance(1999)
  assert.equal(calls, 1)
  await clock.advance(1)
  await second
  assert.equal(calls, 2)
})

test('HTTP has no implicit PyPI Stats pacing', async () => {
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    clock,
    fetch: async () => {
      calls++
      return Response.json({ downloads: 9 })
    }
  })
  await Promise.all([
    http.getJson('https://pypistats.org/a', schema),
    http.getJson('https://pypistats.org/b', schema)
  ])
  assert.equal(calls, 2)
  assert.equal(clock.now(), Date.parse('2026-12-03T00:00:00Z'))
})

test('direct PyPI provider configures one-second Stats pacing', async () => {
  const clock = new VirtualClock()
  const starts: number[] = []
  const context = createProviderContext('', {
    clock,
    fetch: async (input) => {
      if (new URL(String(input)).hostname === 'pypistats.org') {
        starts.push(clock.now())
        return Response.json({ data: { last_month: 20 } })
      }
      return Response.json({ info: {} })
    }
  })
  const first = await pypiDefinition.enrich!(
    { name: 'a', pypi_id: 'a' },
    context
  )
  const second = pypiDefinition.enrich!({ name: 'b', pypi_id: 'b' }, context)
  await flush()
  await clock.advance(999)
  assert.equal(starts.length, 1)
  await clock.advance(1)
  assert.equal((await second).pypi_monthly_downloads, 20)
  assert.equal(first.pypi_monthly_downloads, 20)
  assert.equal(starts[1] - starts[0], 1000)
})

test('invalid minimum intervals reject before fetching', async () => {
  let calls = 0
  const http = new HttpClient({
    fetch: async () => {
      calls++
      return Response.json({ downloads: 9 })
    }
  })
  for (const minimumIntervalMs of [-1, NaN, Infinity])
    await assert.rejects(
      http.getJson(url, schema, { minimumIntervalMs }),
      /minimumIntervalMs must be finite and nonnegative/
    )
  assert.equal(calls, 0)
})

for (const header of [undefined, 'nonsense', '-1']) {
  test(`invalid/missing Retry-After backs off with jitter, not tiny retry cap: ${header}`, async () => {
    const clock = new VirtualClock()
    let calls = 0
    const http = new HttpClient({
      clock,
      fetch: async () => {
        calls++
        return calls <= 3
          ? new Response(null, {
              status: 429,
              headers: header ? { 'retry-after': header } : {}
            })
          : Response.json({ downloads: 4 })
      }
    })
    const result = http.getJson(url, schema)
    await flush()
    for (const wait of [1125, 2250, 4500]) {
      const before = calls
      await clock.advance(wait - 1)
      assert.equal(calls, before)
      await clock.advance(1)
      assert.equal(calls, before + 1)
    }
    assert.deepEqual(await result, { downloads: 4 })
  })
}

test('default 5xx retry bound remains two, with transient backoff', async () => {
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    clock,
    fetch: async () => {
      calls++
      return new Response('private failure', { status: 503 })
    }
  })
  const result = assert.rejects(http.getJson(url, schema), (error) => {
    assert.match(String(error), /503/)
    assert.doesNotMatch(String(error), /private failure/)
    return true
  })
  await flush()
  assert.equal(calls, 1)
  await clock.advance(250)
  assert.equal(calls, 2)
  await clock.advance(500)
  await result
  assert.equal(calls, 3)
})

test('explicit retry cap applies across mixed 5xx and 429 responses', async () => {
  for (const statuses of [
    [503, 429],
    [429, 503]
  ]) {
    const clock = new VirtualClock()
    let calls = 0
    const http = new HttpClient({
      clock,
      retries: 1,
      fetch: async () =>
        new Response(null, {
          status: statuses[calls++],
          headers: { 'retry-after': '1' }
        })
    })
    const result = assert.rejects(http.getJson(url, schema), /429|503/)
    await flush()
    await clock.advance(1000)
    await result
    assert.equal(calls, 2)
  }
})

test('beyond-budget cooldown fails queued requests promptly with safe actionable 429', async () => {
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    clock,
    rateLimitBudgetMs: 2000,
    fetch: async () => {
      calls++
      if (calls > 1) return Response.json({ downloads: 12 })
      return new Response('secret body', {
        status: 429,
        headers: { 'retry-after': '60' }
      })
    }
  })
  const results = await Promise.allSettled([
    http.getJson(`${url}?secret=token`, schema),
    http.getJson(`${url}/queued`, schema)
  ])
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    if (result.status !== 'rejected') throw new Error('expected rejection')
    assert.ok(result.reason instanceof RateLimitError)
    assert.equal(result.reason.status, 429)
    assert.equal(result.reason.retryAt, clock.now() + 60_000)
    assert.match(result.reason.message, /budget/)
    assert.match(result.reason.message, /registry.npmjs.org/)
    assert.doesNotMatch(result.reason.message, /secret|token/)
  }
  assert.equal(calls, 1)
  await clock.advance(60_000)
  assert.deepEqual(await http.getJson(url, schema), { downloads: 12 })
  assert.equal(calls, 2)
})

test('queued wait consumes request budget and does not issue expired request', async () => {
  const clock = new VirtualClock()
  let release: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const urls: string[] = []
  const http = new HttpClient({
    clock,
    rateLimitBudgetMs: 1000,
    fetch: async (input) => {
      urls.push(String(input))
      await gate
      return Response.json({ downloads: 1 })
    }
  })
  const first = assert.rejects(http.getJson(url, schema), /budget/)
  const queued = assert.rejects(http.getJson(`${url}/queued`, schema), /budget/)
  await flush()
  await clock.advance(1000)
  await Promise.all([first, queued])
  release?.()
  await flush()
  assert.deepEqual(urls, [url])
})

test('reset header is honored when remaining is zero', async () => {
  const clock = new VirtualClock()
  let calls = 0
  const http = new HttpClient({
    clock,
    fetch: async () =>
      ++calls === 1
        ? new Response(null, {
            status: 429,
            headers: {
              'retry-after': '1',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(clock.now() / 1000 + 40)
            }
          })
        : Response.json({ downloads: 3 })
  })
  const result = http.getJson(url, schema)
  await flush()
  await clock.advance(39_999)
  assert.equal(calls, 1)
  await clock.advance(1)
  assert.deepEqual(await result, { downloads: 3 })
})

for (const retries of [0, 1]) {
  test(`explicit retries=${retries} still caps 429 retries`, async () => {
    const clock = new VirtualClock()
    let calls = 0
    const http = new HttpClient({
      retries,
      clock,
      fetch: async () => {
        calls++
        return new Response(null, {
          status: 429,
          headers: { 'retry-after': '1' }
        })
      }
    })
    const rejected = assert.rejects(
      http.getJson(url, schema),
      /explicit retry limit/
    )
    await flush()
    if (retries) await clock.advance(1000)
    await rejected
    assert.equal(calls, retries + 1)
  })
}
