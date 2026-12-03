import type { z } from 'zod'
import { packageId } from './ids.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function goFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  return {
    go_id: (mode === 'history'
      ? nonEmptyStringSchema
      : nonEmptyStringSchema.refine((id) => !!goHref(id), 'Invalid Go ID')
    ).optional(),
    go_url: nonEmptyStringSchema.optional(),
    go_dependent_project_count: historyField(
      nonNegativeNumberSchema.optional(),
      mode,
      'number'
    ),
    go_latest_release_published_at: date.optional()
  }
}

function goHref(id: string): string | undefined {
  try {
    packageId(id, true)
    return packageUrl(id, (encoded) => `https://pkg.go.dev/${encoded}`)
  } catch {
    return undefined
  }
}

export const goDefinition: ProviderDefinition<
  'go',
  ReturnType<typeof goFields>,
  false
> = {
  id: 'go',
  monthlyDownloads: false,
  fields: goFields,
  presentation: {
    displayOrder: 70,
    label: 'Go',
    showWhen: 'id',
    select: (p) => ({
      id: p.go_id,
      url: p.go_url,
      metrics: [
        { kind: 'number', icon: '📦', value: p.go_dependent_project_count },
        { kind: 'date', value: p.go_latest_release_published_at }
      ]
    }),
    href: goHref,
    install: (id) => `go install ${id}`
  }
}
