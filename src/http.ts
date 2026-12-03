import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'
import { responseDiagnostics, schemaDiagnostics } from './diagnostics.ts'
import {
  type Clock,
  DEFAULT_RATE_LIMIT_BUDGET_MS,
  OriginQueue,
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
}

interface JsonResponse {
  raw: unknown
  diagnostics: string
}

export function boundedFetch(deps: Dependencies = {}): typeof fetch {
  return async (input, init) => {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? 15_000)
    return (deps.fetch ?? fetch)(input, {
      ...init,
      redirect: 'error',
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal
    })
  }
}

export class HttpClient {
  readonly dependencies: Dependencies
  private readonly request: typeof fetch
  private readonly origins = new Map<string, OriginQueue>()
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
    const interval = options.minimumIntervalMs ?? 0
    if (!Number.isFinite(interval) || interval < 0)
      throw new Error('minimumIntervalMs must be finite and nonnegative')
    const origin = new URL(url).origin
    let state = this.origins.get(origin)
    if (!state) {
      state = new OriginQueue()
      this.origins.set(origin, state)
    }
    state.minRequestIntervalMs = Math.max(state.minRequestIntervalMs, interval)
    if (state.lastStart !== undefined)
      state.nextStart = state.lastStart + state.minRequestIntervalMs
    let response = this.responses.get(url)
    if (!response) {
      response = this.load(url, state)
      this.responses.set(url, response)
      void response.catch(() => this.responses.delete(url))
    }
    const result = await response
    if (result === undefined) return undefined
    const parsed = schema.safeParse(result.raw)
    if (!parsed.success)
      throw new Error(
        `Invalid registry metadata response (${new URL(url).hostname}); ${result.diagnostics}; ${schemaDiagnostics(result.raw, parsed.error)}`
      )
    return parsed.data
  }

  private async load(
    url: string,
    state: OriginQueue
  ): Promise<JsonResponse | undefined> {
    const clock = this.dependencies.clock ?? systemClock
    const deadline =
      clock.now() +
      (this.dependencies.rateLimitBudgetMs ?? DEFAULT_RATE_LIMIT_BUDGET_MS)
    const endpoint = new URL(url)
    endpoint.username = ''
    endpoint.password = ''
    endpoint.search = ''
    endpoint.hash = ''
    const safeUrl = endpoint.toString()
    const controller = new AbortController()
    const alarmController = new AbortController()
    const budgetError = () =>
      new RateLimitError(
        safeUrl,
        Math.max(deadline, state.cooldown, state.nextStart),
        'rate-limit wait budget exhausted (including queued wait)'
      )
    let finished = false
    // The native deadline must not keep an otherwise completed action alive.
    const alarm = this.dependencies.clock
      ? clock.sleep(Math.max(0, deadline - clock.now()))
      : delay(Math.max(0, deadline - clock.now()), undefined, {
          ref: false,
          signal: alarmController.signal
        })
    const expired = alarm.then(() => {
      if (finished) return
      const error = budgetError()
      controller.abort(error)
      throw error
    })
    try {
      const result = await Promise.race([
        state.queue.add(
          () =>
            this.run(url, safeUrl, state, clock, deadline, controller.signal),
          { signal: controller.signal }
        ),
        expired
      ])
      return result ?? undefined
    } finally {
      finished = true
      alarmController.abort()
    }
  }

  private async run(
    url: string,
    safeUrl: string,
    state: OriginQueue,
    clock: Clock,
    deadline: number,
    signal: AbortSignal
  ): Promise<JsonResponse | undefined> {
    let rateRetries = 0
    let serverRetries = 0
    let retries = 0
    let attempts = 0
    const context = () =>
      `operation=GET ${new URL(url).hostname}, attempts=${attempts}`
    for (;;) {
      const start = Math.max(state.cooldown, state.nextStart)
      if (
        state.fatalUntil > clock.now() ||
        start >= deadline ||
        clock.now() >= deadline
      ) {
        throw new RateLimitError(
          safeUrl,
          Math.max(start, clock.now()),
          'rate-limit wait budget exhausted (including queued wait)'
        )
      }
      while (clock.now() < start) await clock.sleep(start - clock.now())
      signal.throwIfAborted()
      // A deduplicated caller may strengthen the policy while this request waits.
      if (clock.now() < Math.max(state.cooldown, state.nextStart)) continue
      state.lastStart = clock.now()
      state.nextStart = state.lastStart + state.minRequestIntervalMs
      let response: Response
      try {
        attempts++
        response = await this.request(url, {
          headers: { 'User-Agent': 'best-of-update-action' },
          signal
        })
      } catch {
        throw new Error(
          `Metadata request failed (${new URL(url).hostname}); ${context()}; failure=network/timeout`
        )
      }
      if (response.status === 404) {
        this.dependencies.warn?.(`Metadata not found: ${url}`)
        return undefined
      }
      const diagnostics = `${context()}, ${responseDiagnostics(response)}`
      if (response.ok) return this.parse(response, url, diagnostics)
      if (response.status === 429) {
        const wait = Math.max(
          1000,
          retryWait(response, clock) ??
            Math.min(
              30_000,
              1000 * 2 ** Math.min(rateRetries, 5) * (1 + clock.random() * 0.25)
            )
        )
        state.cooldown = Math.max(state.cooldown, clock.now() + wait)
        if (state.cooldown >= deadline) {
          state.fatalUntil = state.cooldown
          throw new RateLimitError(
            safeUrl,
            state.cooldown,
            'server retry time exceeds remaining rate-limit wait budget'
          )
        }
        if (
          this.dependencies.retries !== undefined &&
          retries >= this.dependencies.retries
        )
          throw new RateLimitError(
            safeUrl,
            state.cooldown,
            'explicit retry limit exhausted'
          )
        rateRetries++
        retries++
        continue
      }
      if (
        response.status >= 500 &&
        serverRetries < (this.dependencies.retries ?? 2) &&
        retries < (this.dependencies.retries ?? Infinity)
      ) {
        const wait = retryWait(response, clock) ?? 250 * 2 ** serverRetries
        // Do not retry early when the server asks for a wait beyond this bounded job.
        if (wait <= 30_000 && clock.now() + wait < deadline) {
          await clock.sleep(wait)
          serverRetries++
          retries++
          continue
        }
      }
      throw new Error(
        `Metadata HTTP ${response.status} (${new URL(url).hostname}); ${diagnostics}`
      )
    }
  }

  private async parse(
    response: Response,
    url: string,
    diagnostics: string
  ): Promise<JsonResponse> {
    let raw: unknown
    try {
      raw = await response.json()
    } catch {
      throw new Error(
        `Invalid metadata JSON (${new URL(url).hostname}); ${diagnostics}`
      )
    }
    return { raw, diagnostics }
  }
}
