import { z } from 'zod'

// Remote payloads remain strict; CSV decoding is opt-in at field factories.
export const metric = z.number().nonnegative().finite()
export const integer = metric.int().safe()
export const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))
export const text = z.string().nullish()

export function historyField<S extends z.ZodType>(
  schema: S,
  mode: 'input' | 'history',
  representation: 'number' | 'boolean' | 'json' | 'labels'
) {
  if (mode === 'input') return schema
  return z.preprocess((value) => {
    if (typeof value !== 'string') return value
    if (representation === 'number') {
      if (value === 'NaN') return undefined
      const number = Number(value)
      if (!Number.isFinite(number)) throw new Error('Invalid history number')
      return number
    }
    if (representation === 'boolean') {
      if (!/^(true|false)$/i.test(value))
        throw new Error('Invalid history boolean')
      return value.toLowerCase() === 'true'
    }
    // Legacy pandas serialized labels as Python repr.
    if (representation === 'labels' && value.startsWith("['"))
      return value.slice(2, -2).split("', '")
    return JSON.parse(value)
  }, schema)
}

export const nonEmptyStringSchema = z
  .string()
  .refine((value) => !!value.trim(), 'Must be a non-empty string')
export const githubIdSchema = nonEmptyStringSchema.refine((id) => {
  const [owner, repo] = id.split('/')
  return (
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9_.-]+$/.test(id) &&
    owner.length <= 39 &&
    !owner.includes('--') &&
    repo !== '.' &&
    repo !== '..'
  )
}, 'Must be GitHub owner/repo, not a URL')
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
