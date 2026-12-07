import { setTimeout as delay } from 'node:timers/promises'
import PQueue from 'p-queue'
import type { z } from 'zod'
import { responseDiagnostics, schemaDiagnostics } from './diagnostics.ts'

export interface Dependencies {
  fetch?: typeof fetch
  warn?: (message: string) => void
  timeoutMs?: number
  retries?: number
  signal?: AbortSignal
}

// Cap local backoff, but fail rather than retry before a longer server wait.
const MAX_RETRY_WAIT_MS = 60_000

export function boundedFetch(deps: Dependencies = {}): typeof fetch {
  return (input, init) => {
    const signals = [
      AbortSignal.timeout(deps.timeoutMs ?? 15_000),
      deps.signal,
      init?.signal
    ].filter((signal): signal is AbortSignal => !!signal)
    return (deps.fetch ?? fetch)(input, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.any(signals)
    })
  }
}

export function retryWait(response: Response): number | undefined {
  const waits: number[] = []
  const header = response.headers.get('retry-after')?.trim()
  if (header) {
    const wait = /^\d+(?:\.\d+)?$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header) - Date.now()
    if (Number.isFinite(wait)) waits.push(Math.max(0, wait))
  }
  const resetHeader = response.headers.get('x-ratelimit-reset')?.trim()
  const reset = Number(resetHeader)
  if (
    response.headers.get('x-ratelimit-remaining') === '0' &&
    resetHeader &&
    Number.isFinite(reset) &&
    reset >= 0
  )
    waits.push(Math.max(0, reset * 1000 - Date.now()))
  return waits.length ? Math.max(...waits) : undefined
}

interface OriginState {
  queue: PQueue
  minimumIntervalMs: number
  nextEligibleAt: number
}

export class HttpClient {
  private readonly dependencies: Dependencies
  private readonly request: typeof fetch
  private readonly queues = new Map<string, OriginState>()
  private readonly responses = new Map<string, Promise<unknown>>()

  constructor(dependencies: Dependencies = {}) {
    this.dependencies = dependencies
    this.request = boundedFetch(dependencies)
  }

  /** Resolves to undefined when the registry reports 404. */
  async getJson<T>(
    url: string,
    schema: z.ZodType<T>,
    options: { minimumIntervalMs?: number } = {}
  ): Promise<T | undefined> {
    const { origin, hostname } = new URL(url)
    const state = this.queue(origin, options.minimumIntervalMs)
    let pending = this.responses.get(url)
    if (!pending) {
      pending = state.queue.add(() => this.load(url, hostname, state), {
        signal: this.dependencies.signal
      })
      this.responses.set(url, pending)
      pending.catch(() => this.responses.delete(url))
    }
    const raw = await pending
    if (raw === undefined) return undefined
    const parsed = schema.safeParse(raw)
    if (!parsed.success)
      throw new Error(
        `Invalid registry metadata response (${hostname}); ${schemaDiagnostics(parsed.error)}`
      )
    return parsed.data
  }

  // One request at a time per origin, so a retry backoff also delays later calls.
  private queue(origin: string, interval = 0): OriginState {
    let state = this.queues.get(origin)
    if (!state) {
      state = {
        queue: new PQueue({ concurrency: 1 }),
        minimumIntervalMs: interval,
        nextEligibleAt: 0
      }
      this.queues.set(origin, state)
    } else if (interval > state.minimumIntervalMs) {
      if (state.nextEligibleAt > 0)
        state.nextEligibleAt += interval - state.minimumIntervalMs
      state.minimumIntervalMs = interval
    }
    return state
  }

  private async load(
    url: string,
    host: string,
    state: OriginState
  ): Promise<unknown> {
    const { retries = 10, signal, warn } = this.dependencies
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      while (performance.now() < state.nextEligibleAt) {
        await delay(
          Math.max(0, state.nextEligibleAt - performance.now()),
          undefined,
          {
            signal
          }
        )
        signal?.throwIfAborted()
      }
      signal?.throwIfAborted()
      state.nextEligibleAt = performance.now() + state.minimumIntervalMs
      let response: Response
      try {
        response = await this.request(url, {
          headers: { 'User-Agent': 'best-of-update-action' }
        })
      } catch (cause) {
        signal?.throwIfAborted()
        throw new Error(`Metadata request failed (${host})`, { cause })
      }
      if (response.status === 404) {
        warn?.(`Metadata not found: ${url}`)
        return undefined
      }
      if (response.ok) {
        try {
          return await response.json()
        } catch (cause) {
          throw new Error(
            `Invalid metadata JSON (${host}); ${responseDiagnostics(response)}`,
            { cause }
          )
        }
      }
      const backoff = Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS)
      const wait = Math.max(retryWait(response) ?? 0, backoff)
      if (
        (response.status !== 429 && response.status < 500) ||
        attempt >= retries ||
        wait > MAX_RETRY_WAIT_MS
      )
        throw new Error(
          `Metadata HTTP ${response.status} (${host}); ${responseDiagnostics(response)}`
        )
      warn?.(
        `Metadata HTTP ${response.status} (${host}); retrying in ${Math.ceil(wait / 1000)}s`
      )
      await delay(wait, undefined, { signal })
    }
  }
}
