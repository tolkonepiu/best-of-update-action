import { z } from 'zod'

export type SchemaMode = 'input' | 'history'

// Remote payloads remain strict; CSV decoding is opt-in at field factories.
export const metric = z.number().nonnegative().finite()
export const integer = metric.int().safe()
export const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))

export const nonEmptyStringSchema = z
  .string()
  .refine((value) => !!value.trim(), 'Must be a non-empty string')

export const nonNegativeNumberSchema = z.number().nonnegative()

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

// Pandas timestamps are valid history; preserve their spelling rather than applying YAML's ISO rules.
export const historyDateSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid history date')

type HistoryRepresentation = 'number' | 'boolean' | 'json' | 'labels'

const decoders: Record<HistoryRepresentation, (value: string) => unknown> = {
  number(value) {
    if (value === 'NaN') return undefined
    const number = Number(value)
    if (!Number.isFinite(number)) throw new Error('Invalid history number')
    return number
  },
  boolean(value) {
    if (!/^(true|false)$/i.test(value))
      throw new Error('Invalid history boolean')
    return value.toLowerCase() === 'true'
  },
  // Legacy pandas serialized labels as Python repr.
  labels: (value) =>
    value.startsWith("['")
      ? value.slice(2, -2).split("', '")
      : JSON.parse(value),
  json: (value) => JSON.parse(value)
}

/** Decodes the CSV string form of a field in history mode; YAML input stays strict. */
export function historyField<S extends z.ZodType>(
  schema: S,
  mode: SchemaMode,
  representation: HistoryRepresentation
) {
  if (mode === 'input') return schema
  const decode = decoders[representation]
  return z.preprocess(
    (value) => (typeof value === 'string' ? decode(value) : value),
    schema
  )
}
