import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { HttpClient, retryWait } from '../src/http.ts'

const url = 'https://registry.example/pkg'
const schema = z.object({ value: z.number() })

test('identical URLs are fetched once, without redirects, and each schema applies', async () => {
  const inits: (RequestInit | undefined)[] = []
  const http = new HttpClient({
    fetch: async (_input, init) => {
      inits.push(init)
      return Response.json({ value: 1, extra: 'x' })
    }
  })
  const [a, b] = await Promise.all([
    http.getJson(url, schema),
    http.getJson(url, z.object({ extra: z.string() }))
  ])
  assert.deepEqual(a, { value: 1 })
  assert.deepEqual(b, { extra: 'x' })
  assert.equal(inits.length, 1)
  assert.equal(inits[0]?.redirect, 'error')
  await assert.rejects(
    http.getJson(url, z.object({ missing: z.string() })),
    /Invalid registry metadata response \(registry\.example\).*missing/
  )
})

test('404 resolves to undefined with a warning', async () => {
  const warnings: string[] = []
  const http = new HttpClient({
    warn: (message) => warnings.push(message),
    fetch: async () => new Response(null, { status: 404 })
  })
  assert.equal(await http.getJson(url, schema), undefined)
  assert.deepEqual(warnings, [`Metadata not found: ${url}`])
})

test('network and JSON failures keep their cause but not the body', async () => {
  const network = new TypeError('fetch failed')
  await assert.rejects(
    new HttpClient({
      fetch: async () => {
        throw network
      }
    }).getJson(url, schema),
    (error: Error) => {
      assert.match(
        error.message,
        /Metadata request failed \(registry\.example\)/
      )
      assert.equal(error.cause, network)
      return true
    }
  )
  await assert.rejects(
    new HttpClient({
      fetch: async () => new Response('<html>secret-body</html>')
    }).getJson(url, schema),
    (error: Error) => {
      assert.match(error.message, /Invalid metadata JSON .*status=200/)
      assert.doesNotMatch(error.message, /secret-body/)
      assert.ok(error.cause instanceof SyntaxError)
      return true
    }
  )
})

test('429 and 5xx retry within the retry bound; other errors do not retry', async () => {
  for (const status of [429, 503]) {
    let calls = 0
    const warnings: string[] = []
    const http = new HttpClient({
      warn: (message) => warnings.push(message),
      fetch: async () =>
        ++calls < 3
          ? new Response(null, { status, headers: { 'retry-after': '0' } })
          : Response.json({ value: 2 })
    })
    assert.deepEqual(await http.getJson(url, schema), { value: 2 })
    assert.equal(calls, 3)
    assert.equal(warnings.length, 2)
  }
  for (const [status, retries, expected] of [
    [503, 1, 2],
    [403, 2, 1],
    [400, 2, 1]
  ]) {
    let calls = 0
    await assert.rejects(
      new HttpClient({
        retries,
        fetch: async () => {
          calls++
          return new Response(null, { status, headers: { 'retry-after': '0' } })
        }
      }).getJson(url, schema),
      new RegExp(`Metadata HTTP ${status} \\(registry\\.example\\)`)
    )
    assert.equal(calls, expected)
  }
})

test('server waits beyond one minute fail immediately', async () => {
  let calls = 0
  await assert.rejects(
    new HttpClient({
      fetch: async () => {
        calls++
        return new Response(null, {
          status: 429,
          headers: { 'retry-after': '3600' }
        })
      }
    }).getJson(url, schema),
    /Metadata HTTP 429/
  )
  assert.equal(calls, 1)
})

test('retryWait honors Retry-After seconds, HTTP dates and exhausted quotas', () => {
  const response = (headers: Record<string, string>) =>
    new Response(null, { status: 429, headers })
  assert.equal(retryWait(response({ 'retry-after': '2' })), 2000)
  const date = retryWait(
    response({ 'retry-after': new Date(Date.now() + 5000).toUTCString() })
  )
  assert.ok(date !== undefined && date > 3000 && date <= 5000)
  const reset = retryWait(
    response({
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 10)
    })
  )
  assert.ok(reset !== undefined && reset > 8000 && reset <= 10_000)
  assert.equal(retryWait(response({ 'retry-after': 'nonsense' })), undefined)
  assert.equal(retryWait(response({})), undefined)
})

test('requests to one origin are serialized and paced; other origins are not', async () => {
  const starts = new Map<string, number[]>()
  let active = 0
  let maxActive = 0
  const http = new HttpClient({
    fetch: async (input) => {
      const { hostname } = new URL(String(input))
      starts.set(hostname, [...(starts.get(hostname) ?? []), Date.now()])
      if (hostname === 'paced.example') {
        maxActive = Math.max(maxActive, ++active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active--
      }
      return Response.json({ value: 1 })
    }
  })
  const begin = Date.now()
  await Promise.all([
    ...[1, 2, 3].map((index) =>
      http.getJson(`https://paced.example/${index}`, schema, {
        minimumIntervalMs: 200
      })
    ),
    http.getJson('https://other.example/1', schema)
  ])
  const paced = starts.get('paced.example')!
  assert.equal(maxActive, 1)
  for (let index = 1; index < paced.length; index++)
    assert.ok(paced[index] - paced[index - 1] >= 190)
  assert.ok(starts.get('other.example')![0] - begin < 150)
})

test('timeouts and run cancellation abort requests and backoff', async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) =>
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    )
  await assert.rejects(
    new HttpClient({ timeoutMs: 20, fetch: hanging }).getJson(url, schema),
    (error: Error) =>
      /Metadata request failed/.test(error.message) &&
      (error.cause as Error).name === 'TimeoutError'
  )
  const controller = new AbortController()
  let calls = 0
  const http = new HttpClient({
    signal: controller.signal,
    fetch: async () => {
      calls++
      return new Response(null, {
        status: 503,
        headers: { 'retry-after': '30' }
      })
    }
  })
  const pending = http.getJson(url, schema)
  const queued = http.getJson(`${url}/other`, schema)
  setTimeout(() => controller.abort(new Error('run aborted')), 20)
  await assert.rejects(pending, /run aborted/)
  await assert.rejects(queued, /run aborted/)
  assert.equal(calls, 1)
})
