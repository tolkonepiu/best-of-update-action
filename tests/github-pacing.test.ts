import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import {
  GitHubPacing,
  type GitHubClock
} from '../src/providers/github/pacing.ts'
import { GitHubClient } from '../src/providers/github/client.ts'

function fakeClock() {
  let time = 0
  const sleeps: number[] = []
  return {
    now: () => time,
    advance: (ms: number) => {
      time += ms
    },
    sleeps,
    sleep: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted()
      sleeps.push(ms)
      time += ms
    }
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

for (const slow of [false, true]) {
  test(`one queue serializes parallel ${slow ? 'slow' : 'fast'} attempts with fixed start spacing`, async () => {
    const clock = fakeClock()
    const starts: number[] = []
    let active = 0
    const pacer = new GitHubPacing(
      {
        fetch: async () => {
          assert.equal(active++, 0)
          starts.push(clock.now())
          clock.advance(slow && starts.length === 2 ? 600 : 20)
          active--
          return Response.json({})
        }
      },
      clock
    )
    await Promise.all(
      Array.from({ length: 3 }, () =>
        pacer.request(() => pacer.fetch('https://api.github.com/graphql'))
      )
    )
    assert.deepEqual(starts, slow ? [0, 250, 850] : [0, 250, 500])
    assert.deepEqual(clock.sleeps, slow ? [230] : [230, 230])
    assert.equal(clock.now(), slow ? 870 : 520)
  })
}

test('failures are paced and do not poison later queue tasks', async () => {
  const clock = fakeClock()
  let calls = 0
  const starts: number[] = []
  const pacer = new GitHubPacing(
    {
      fetch: async () => {
        starts.push(clock.now())
        clock.advance(400)
        if (++calls === 1) throw new TypeError('transport')
        return new Response(null, { status: 204, statusText: 'No Content' })
      }
    },
    clock
  )
  await assert.rejects(
    pacer.request(() => pacer.fetch('https://api.github.com')),
    /transport/
  )
  const response = await pacer.request(() =>
    pacer.fetch('https://api.github.com')
  )
  assert.deepEqual(starts, [0, 400])
  assert.equal(response.status, 204)
  assert.equal(response.statusText, 'No Content')
  assert.equal(response.body, null)
})

test('full slow bodies stay serial and determine latency; response metadata survives buffering', async () => {
  const clock = fakeClock()
  const body = deferred<void>()
  const entered = deferred<void>()
  let calls = 0
  const starts: number[] = []
  const pacer = new GitHubPacing(
    {
      fetch: async () => {
        starts.push(clock.now())
        if (++calls > 1) return Response.json({})
        const response = new Response(
          new ReadableStream({
            async start(controller) {
              entered.resolve()
              await body.promise
              clock.advance(700)
              controller.enqueue(new TextEncoder().encode('hello'))
              controller.close()
            }
          }),
          { status: 201, statusText: 'Created', headers: { 'x-test': 'yes' } }
        )
        Object.defineProperty(response, 'url', {
          value: 'https://api.github.com/final'
        })
        return response
      }
    },
    clock
  )
  const first = pacer.request(() => pacer.fetch('https://api.github.com'))
  const second = pacer.request(() => pacer.fetch('https://api.github.com'))
  await entered.promise
  assert.equal(calls, 1)
  body.resolve()
  const response = await first
  await second
  assert.deepEqual(starts, [0, 700])
  assert.equal(await response.text(), 'hello')
  assert.equal(response.status, 201)
  assert.equal(response.statusText, 'Created')
  assert.equal(response.headers.get('x-test'), 'yes')
  assert.equal(response.url, 'https://api.github.com/final')
})

test('buffered decoded bodies drop wire encoding and length but preserve other headers', async () => {
  const pacer = new GitHubPacing(
    {
      fetch: async () =>
        new Response('decoded', {
          headers: {
            'content-encoding': 'gzip',
            'content-length': '999',
            'content-type': 'text/plain',
            'x-github-request-id': 'test'
          }
        })
    },
    fakeClock()
  )
  const response = await pacer.request(() =>
    pacer.fetch('https://api.github.com')
  )
  assert.equal(await response.text(), 'decoded')
  assert.equal(response.headers.get('content-encoding'), null)
  assert.equal(response.headers.get('content-length'), null)
  assert.equal(response.headers.get('content-type'), 'text/plain')
  assert.equal(response.headers.get('x-github-request-id'), 'test')
})

test('native and polyfilled null-body statuses stay bodyless after buffering', async () => {
  for (const status of [204, 205, 304]) {
    for (const stream of [false, true]) {
      const source = new Response(null, { status, statusText: 'Bodyless' })
      if (stream)
        Object.defineProperty(source, 'body', {
          value: new ReadableStream({
            start(controller) {
              controller.close()
            }
          })
        })
      const pacer = new GitHubPacing({ fetch: async () => source }, fakeClock())
      const response = await pacer.request(() =>
        pacer.fetch('https://api.github.com')
      )
      assert.equal(response.status, status)
      assert.equal(response.statusText, 'Bodyless')
      assert.equal(response.body, null)
      assert.equal(await response.text(), '')
    }
  }
})

test('queued cancellation never fetches later and leaves queue usable', async () => {
  const controller = new AbortController()
  const gate = deferred<void>()
  const pacer = new GitHubPacing({}, fakeClock())
  const first = pacer.request(() => gate.promise)
  let called = false
  const queued = pacer.request(async () => {
    called = true
  }, controller.signal)
  controller.abort(new Error('queued stop'))
  await assert.rejects(queued)
  gate.resolve()
  await first
  await pacer.request(async () => {})
  assert.equal(called, false)
})

test('quiet wait is abortable and rechecks signal even when a test sleep ignores it', async () => {
  for (const ignoresSignal of [false, true]) {
    const controller = new AbortController()
    const sleeping = deferred<void>()
    const gate = deferred<void>()
    const clock: GitHubClock = {
      now: () => 0,
      sleep: async (_ms, signal) => {
        sleeping.resolve()
        if (ignoresSignal) return gate.promise
        await new Promise<void>((_resolve, reject) =>
          signal!.addEventListener('abort', () => reject(signal!.reason), {
            once: true
          })
        )
      }
    }
    let calls = 0
    const pacer = new GitHubPacing(
      {
        signal: controller.signal,
        fetch: async () => {
          calls++
          return Response.json({})
        }
      },
      clock
    )
    await pacer.request(() => pacer.fetch('https://api.github.com'))
    const pending = pacer.request(
      () => pacer.fetch('https://api.github.com'),
      controller.signal
    )
    const rejected = assert.rejects(pending)
    await sleeping.promise
    controller.abort(new Error('wait stop'))
    gate.resolve()
    await rejected
    assert.equal(calls, 1)
  }
})

test('body cancellation cancels the stream and releases the queue', async () => {
  const controller = new AbortController()
  const entered = deferred<void>()
  let cancelled = false
  const pacer = new GitHubPacing(
    {
      signal: controller.signal,
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull() {
              entered.resolve()
            },
            cancel() {
              cancelled = true
            }
          })
        )
    },
    fakeClock()
  )
  const pending = pacer.request(() => pacer.fetch('https://api.github.com'))
  const rejected = assert.rejects(pending, /body stop/)
  await entered.promise
  controller.abort(new Error('body stop'))
  await rejected
  assert.equal(cancelled, true)
  await pacer.request(async () => {})
})

test('body deadline remains active after headers arrive', async (t) => {
  const controller = new AbortController()
  const entered = deferred<void>()
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 123)
    return controller.signal
  })
  let cancelled = false
  const pacer = new GitHubPacing(
    {
      fetch: async (_input, init) => {
        assert.equal(init!.signal!.aborted, false)
        return new Response(
          new ReadableStream({
            pull() {
              entered.resolve()
            },
            cancel() {
              cancelled = true
            }
          })
        )
      },
      timeoutMs: 123
    },
    fakeClock()
  )
  const pending = pacer.request(() => pacer.fetch('https://api.github.com'))
  const rejected = assert.rejects(pending, /deadline signal/)
  await entered.promise
  controller.abort(new DOMException('deadline signal', 'TimeoutError'))
  await rejected
  assert.equal(cancelled, true)
})

for (const status of [403, 502]) {
  test(`provider serializes other repositories throughout SDK HTTP ${status} retries and paces attempts`, async (t) => {
    t.mock.timers.enable({
      apis: ['setTimeout', 'Date'],
      now: 1_800_000_000_000
    })
    const starts: { repo: string; at: number }[] = []
    const warnings: string[] = []
    let retries = 0
    const source = new GitHubClient(
      'token',
      {
        retries: status === 502 ? 1 : 0,
        warn: (message) => warnings.push(message),
        fetch: async (_input, init) => {
          const { variables } = JSON.parse(String(init?.body)) as {
            variables: { repo: string }
          }
          starts.push({ repo: variables.repo, at: Date.now() })
          if (variables.repo === 'first' && retries++ === 0)
            return Response.json(
              {
                message:
                  status === 403
                    ? 'You have exceeded a secondary rate limit.'
                    : 'Bad gateway'
              },
              {
                status,
                headers: { 'retry-after': '2' }
              }
            )
          return Response.json({
            data: { repository: null },
            errors: [{ type: 'NOT_FOUND' }]
          })
        }
      },
      {
        now: () => Date.now(),
        sleep: async (ms, signal) => {
          signal?.throwIfAborted()
          await new Promise<void>((resolve) => setTimeout(resolve, ms))
        }
      }
    )
    let done = false
    const pending = Promise.all(
      ['first', 'second'].map((repo) =>
        source.enrich({ name: repo, github_id: `owner/${repo}` }, new Date())
      )
    )
    pending.then(
      () => {
        done = true
      },
      () => {
        done = true
      }
    )
    for (let i = 0; i < 200 && !done; i++) {
      await setImmediate()
      t.mock.timers.tick(100)
    }
    assert.equal(done, true)
    await pending
    assert.deepEqual(
      starts.map(({ repo }) => repo),
      ['first', 'first', 'second']
    )
    assert.ok(starts[1].at - starts[0].at >= (status === 403 ? 2000 : 250))
    assert.ok(starts[2].at - starts[1].at >= 250)
    if (status === 403) assert.match(warnings[0], /secondary rate limit/)
    else assert.equal(warnings.length, 2)
  })
}
