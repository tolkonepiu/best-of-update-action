import { z } from 'zod'

export const nonEmptyStringSchema = z
  .string()
  .refine((value) => !!value.trim(), 'Must be a non-empty string')
export const nonNegativeNumberSchema = z.number().nonnegative()
export const yamlDateSchema = nonEmptyStringSchema.refine((value) => {
  const day =
    /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
      value
    )?.[1]
  return (
    !!day &&
    Number.isFinite(Date.parse(value)) &&
    new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day
  )
}, 'Must be a valid ISO date or timestamp')
