import { z } from 'zod'
import type { ProviderDefinitions } from './types.ts'

type UnionToIntersection<U> = (
  U extends unknown ? (value: U) => void : never
) extends (value: infer I) => void
  ? I
  : never

export type ProviderShape<D extends ProviderDefinitions> = Extract<
  UnionToIntersection<ReturnType<D[number]['fields']>>,
  z.ZodRawShape
>
export type DownloadSourceFor<D extends ProviderDefinitions> = Extract<
  D[number],
  { readonly monthlyDownloads: true }
>['id']

export function collectProviderFields<D extends ProviderDefinitions>(
  registry: D,
  date: z.ZodType<string>,
  mode: 'input' | 'history'
): ProviderShape<D> {
  const ids = new Set<string>()
  const fields: Record<string, z.ZodRawShape[string]> = {}
  for (const definition of registry) {
    if (ids.has(definition.id))
      throw new Error(`Duplicate provider ID: ${definition.id}`)
    ids.add(definition.id)
    for (const [key, schema] of Object.entries(definition.fields(date, mode))) {
      if (Object.hasOwn(fields, key))
        throw new Error(`Duplicate provider field: ${key}`)
      fields[key] = schema
    }
  }
  return fields as ProviderShape<D>
}

export function createDownloadSourceSchema<D extends ProviderDefinitions>(
  registry: D
): z.ZodEnum<{ [K in DownloadSourceFor<D>]: K }> {
  const ids = registry
    .filter((definition) => definition.monthlyDownloads)
    .map((definition) => definition.id)
  if (!ids.length) throw new Error('At least one download source is required')
  return z.enum(ids as [DownloadSourceFor<D>, ...DownloadSourceFor<D>[]])
}

export function packageUrl(
  rawId: string,
  encodedHref: (id: string) => string,
  separator: '/' | ':' = '/'
): string | undefined {
  if (!rawId || /[\s<>`"'\\]/.test(rawId)) return undefined
  return encodedHref(
    rawId.split(separator).map(encodeURIComponent).join(separator)
  )
}
