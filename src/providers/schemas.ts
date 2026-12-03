import { z } from 'zod'

export const metric = z.number().nonnegative().finite()
export const integer = metric.int().safe()
export const timestamp = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)))
export const text = z.string().nullish()
