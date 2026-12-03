import PQueue from 'p-queue'
import type { z } from 'zod'
import { responseDiagnostics, schemaDiagnostics } from './diagnostics.ts'
import {
  type Clock,
  DEFAULT_RATE_LIMIT_BUDGET_MS,
  RateLimitError,
  retryWait,
  systemClock
} from './http-rate-limit.ts'

export {
  type Clock,
  DEFAULT_RATE_LIMIT_BUDGET_MS,
  RateLimitError
} from './http-rate-limit.ts'

export interface Dependencies {
  fetch?: typeof fetch
  warn?: (message: string) => void
  timeoutMs?: number
  retries?: number
  rateLimitBudgetMs?: number
  clock?: Clock
  signal?: AbortSignal
}

interface JsonResponse {
  raw: unknown
  diagnostics: string
}

export function boundedFetch(deps: Dependencies = {}): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController()
    const signals = [controller.signal, deps.signal, init?.signal].filter(
      (signal): signal is AbortSignal => !!signal
    )
    const signal = AbortSignal.any(signals)
    const timer = setTimeout(
      () => controller.abort(new Error('Metadata request timeout')),
      deps.timeoutMs ?? 15_000
    )
    try {
      signal.throwIfAborted()
      return await (deps.fetch ?? fetch)(input, {
        ...init,
        redirect: 'error',
        signal
      })
    } finally {
      clearTimeout(timer)
    }
  }
}

interface Origin {
  queue: PQueue
  interval: number
  lastStart: number
  retryAt: number
}

export class HttpClient {
  readonly dependencies: Dependencies
  private readonly request: typeof fetch
  private readonly origins = new Map<string, Origin>()
  private readonly responses = new Map<
    string,
    Promise<JsonResponse | undefined>
  >()

  constructor(dependencies: Dependencies = {}) {
    this.dependencies = dependencies
    this.request = boundedFetch(dependencies)
  }

  async getJson<T>(
    url: string,
    schema: z.ZodType<T>,
    options: { minimumIntervalMs?: number } = {}
  ): Promise<T | undefined> {
    this.dependencies.signal?.throwIfAborted()
    const endpoint = new URL(url)
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password
    )
      throw new Error(`Invalid metadata URL (${endpoint.hostname})`)
    const interval = options.minimumIntervalMs ?? 0
    if (!Number.isFinite(interval) || interval < 0)
      throw new Error('minimumIntervalMs must be finite and nonnegative')
    let origin = this.origins.get(endpoint.origin)
    if (!origin) {
      origin = {
        queue: new PQueue({ concurrency: 1 }),
        interval: 0,
        lastStart: -Infinity,
        retryAt: 0
      }
      this.origins.set(endpoint.origin, origin)
    }
    // Pacing can strengthen after an in-flight/cached consumer; keep it on the shared origin.
    origin.interval = Math.max(origin.interval, interval)
    let pending = this.responses.get(url)
    if (!pending) {
      pending = this.load(url, origin)
      this.responses.set(url, pending)
      void pending.catch(() => this.responses.delete(url))
    }
    const response = await pending
    if (!response) return undefined
    const parsed = schema.safeParse(response.raw)
    if (!parsed.success)
      throw new Error(
        `Invalid registry metadata response (${endpoint.hostname}); ${response.diagnostics}; ${schemaDiagnostics(response.raw, parsed.error)}`
      )
    return parsed.data
  }

  private async load(
    url: string,
    origin: Origin
  ): Promise<JsonResponse | undefined> {
    const clock = this.dependencies.clock ?? systemClock
    const deadline =
      clock.now() +
      (this.dependencies.rateLimitBudgetMs ?? DEFAULT_RATE_LIMIT_BUDGET_MS)
    const controller = new AbortController()
    const alarm = new AbortController()
    const signal = this.dependencies.signal
      ? AbortSignal.any([controller.signal, this.dependencies.signal])
      : controller.signal
    const host = new URL(url).hostname
    const exhausted = () =>
      new RateLimitError(
        host,
        Math.max(deadline, origin.retryAt),
        'rate-limit wait budget exhausted (including queued wait)'
      )
    void clock.sleep(Math.max(0, deadline - clock.now()), alarm.signal).then(
      () => {
        if (!alarm.signal.aborted) controller.abort(exhausted())
      },
      () => {}
    )
    try {
      return await origin.queue.add(
        async () => {
          for (let attempt = 0; ; attempt++) {
            for (;;) {
              signal.throwIfAborted()
              const start = Math.max(
                origin.retryAt,
                origin.lastStart + origin.interval
              )
              if (start >= deadline || clock.now() >= deadline)
                throw exhausted()
              if (start <= clock.now()) break
              await clock.sleep(start - clock.now(), signal)
            }
            origin.lastStart = clock.now()
            let response: Response
            try {
              response = await this.request(url, {
                headers: { 'User-Agent': 'best-of-update-action' },
                signal
              })
              signal.throwIfAborted()
            } catch (cause) {
              if (signal.aborted) throw signal.reason
              throw new Error(
                `Metadata request failed (${host}); operation=GET ${host}, attempts=${attempt + 1}; failure=network/timeout`,
                { cause }
              )
            }
            const diagnostics = `operation=GET ${host}, attempts=${attempt + 1}, ${responseDiagnostics(response)}`
            if (response.status === 404) {
              this.dependencies.warn?.(`Metadata not found: ${host}`)
              return undefined
            }
            if (response.ok) {
              try {
                return { raw: await response.json(), diagnostics }
              } catch (cause) {
                throw new Error(
                  `Invalid metadata JSON (${host}); ${diagnostics}`,
                  { cause }
                )
              }
            }
            const rate = response.status === 429
            const wait =
              retryWait(response, clock) ??
              (rate
                ? Math.min(
                    30_000,
                    1000 *
                      2 ** Math.min(attempt, 5) *
                      (1 + clock.random() * 0.25)
                  )
                : 250 * 2 ** attempt)
            if (rate) {
              origin.retryAt = Math.max(
                origin.retryAt,
                clock.now() + Math.max(1000, wait)
              )
              if (origin.retryAt >= deadline) throw exhausted()
              if (attempt >= (this.dependencies.retries ?? Infinity))
                throw new RateLimitError(
                  host,
                  origin.retryAt,
                  'explicit retry limit exhausted'
                )
            } else if (
              response.status >= 500 &&
              attempt < (this.dependencies.retries ?? 2) &&
              wait <= 30_000 &&
              clock.now() + wait < deadline
            ) {
              origin.retryAt = Math.max(origin.retryAt, clock.now() + wait)
            } else {
              throw new Error(
                `Metadata HTTP ${response.status} (${host}); ${diagnostics}`
              )
            }
            // The queued task holds its origin during backoff, so later requests cannot bypass it.
          }
        },
        { signal }
      )
    } finally {
      alarm.abort()
    }
  }
}
