/** Whole UTC calendar months between `value` and `now`; negative for future dates. */
export function monthsSince(value: string, now: Date): number {
  const date = new Date(value)
  return (
    (now.getUTCFullYear() - date.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    date.getUTCMonth()
  )
}

/** Month count to divide a cumulative total by, at least one. */
export function monthsForRate(
  value: string | null | undefined,
  now: Date
): number | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined
  return Math.max(1, monthsSince(value, now))
}
