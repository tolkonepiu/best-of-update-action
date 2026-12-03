import { z } from 'zod'
import { projectFields, type ProjectFor } from './project.ts'
import { providerDefinitions } from '../providers/index.ts'
import type { ProviderDefinitions } from '../providers/types.ts'

export const historyDateSchema = z
  .string()
  .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid history date')

export const historyCsvSchema = z.array(z.record(z.string(), z.string()))

// Pandas timestamps are valid history; preserve their spelling rather than applying YAML's ISO rules.
export function createHistoryRecordSchema<const D extends ProviderDefinitions>(
  registry: D
): z.ZodType<ProjectFor<D>> {
  return z.looseObject(
    projectFields(historyDateSchema, registry, 'history')
  ) as unknown as z.ZodType<ProjectFor<D>>
}

export const historyRecordSchema =
  createHistoryRecordSchema(providerDefinitions)
