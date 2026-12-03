import { setTimeout as delay } from 'node:timers/promises'
import PQueue from 'p-queue'

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
  random(): number
}

export const DEFAULT_RATE_LIMIT_BUDGET_MS = 300_000
export const systemClock: Clock = {
  now: Date.now,
  sleep: (ms) => delay(ms),
  random: Math.random
}

export class RateLimitError extends Error {
  readonly status = 429
  readonly endpoint: string
  readonly retryAt: number
  readonly reason: string
  constructor(endpoint: string, retryAt: number, reason: string) {
    super(
      `Metadata HTTP 429 (${endpoint}); retry at ${new Date(retryAt).toISOString()}: ${reason}`
    )
    this.name = 'RateLimitError'
    this.endpoint = endpoint
    this.retryAt = retryAt
    this.reason = reason
  }
}

export class OriginQueue {
  readonly queue = new PQueue({ concurrency: 1 })
  cooldown = 0
  nextStart = 0
  minRequestIntervalMs = 0
  lastStart?: number
  fatalUntil = 0
}

export function retryWait(
  response: Response,
  clock: Clock
): number | undefined {
  const header = response.headers.get('retry-after')?.trim()
  let wait: number | undefined
  if (header) {
    wait = /^\d+(?:\.\d+)?$/.test(header)
      ? Number(header) * 1000
      : /[a-z]/i.test(header)
        ? Date.parse(header) - clock.now()
        : undefined
  }
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = response.headers.get('x-ratelimit-reset')
    if (reset && Number.isFinite(Number(reset))) {
      const resetWait = Number(reset) * 1000 - clock.now()
      wait =
        wait !== undefined && Number.isFinite(wait)
          ? Math.max(wait, resetWait)
          : resetWait
    }
  }
  return wait !== undefined && Number.isFinite(wait)
    ? Math.max(0, wait)
    : undefined
}
