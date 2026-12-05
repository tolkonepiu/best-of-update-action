import { setTimeout as delay } from 'node:timers/promises'
import PQueue from 'p-queue'
import { boundedFetch, type Dependencies } from '../../shared/http.ts'

export interface GitHubClock {
  now: () => number
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>
}

const clock: GitHubClock = {
  now: () => performance.now(),
  sleep: async (ms, signal) => {
    await delay(ms, undefined, { signal })
  }
}

// Keep the timeout active until the body is consumed, not just until headers arrive.
async function buffer(
  response: Response,
  signal?: AbortSignal
): Promise<Response> {
  const reader = response.body?.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  const abort = () => {
    void reader?.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        signal?.throwIfAborted()
        if (done) break
        chunks.push(value)
      }
    }
    const headers = new Headers(response.headers)
    headers.delete('content-encoding')
    headers.delete('content-length')
    const result = new Response(
      reader && ![204, 205, 304].includes(response.status)
        ? new Blob(chunks)
        : null,
      {
        status: response.status,
        statusText: response.statusText,
        headers
      }
    )
    Object.defineProperty(result, 'url', { value: response.url })
    return result
  } finally {
    signal?.removeEventListener('abort', abort)
    reader?.releaseLock()
  }
}

export class GitHubPacing {
  private readonly queue = new PQueue({ concurrency: 1 })
  private nextEligibleAt = 0
  readonly fetch: typeof fetch

  constructor(dependencies: Dependencies, time: GitHubClock = clock) {
    const transport = boundedFetch({
      ...dependencies,
      fetch: async (input, init) =>
        buffer(
          await (dependencies.fetch ?? fetch)(input, init),
          init?.signal ?? undefined
        )
    })
    this.fetch = async (input, init) => {
      const signals = [dependencies.signal, init?.signal].filter(
        (signal): signal is AbortSignal => !!signal
      )
      const signal = AbortSignal.any(signals)
      signal.throwIfAborted()
      while (time.now() < this.nextEligibleAt) {
        await time.sleep(Math.max(0, this.nextEligibleAt - time.now()), signal)
        signal.throwIfAborted()
      }
      signal.throwIfAborted()
      const start = time.now()
      this.nextEligibleAt = start + 250
      return transport(input, { ...init, signal })
    }
  }

  // Hold admission through SDK retries and their server-requested cooldowns.
  async request<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    return this.queue.add(
      async () => {
        signal?.throwIfAborted()
        return task()
      },
      { signal }
    )
  }
}
