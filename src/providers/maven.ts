import { packageId } from './ids.ts'
import type { z } from 'zod'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function mavenFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  return {
    maven_id: (mode === 'history'
      ? nonEmptyStringSchema
      : nonEmptyStringSchema.refine((id) => !!mavenHref(id), 'Invalid Maven ID')
    ).optional(),
    maven_url: nonEmptyStringSchema.optional(),
    maven_dependent_project_count: historyField(
      nonNegativeNumberSchema.optional(),
      mode,
      'number'
    ),
    maven_latest_release_published_at: date.optional()
  }
}

function mavenHref(id: string): string | undefined {
  const parts = id.split(':')
  if (parts.length !== 2) return undefined
  try {
    parts.forEach((part) => packageId(part))
    return packageUrl(
      id,
      (encoded) =>
        `https://central.sonatype.com/artifact/${encoded.replace(':', '/')}`,
      ':'
    )
  } catch {
    return undefined
  }
}

export const mavenDefinition: ProviderDefinition<
  'maven',
  ReturnType<typeof mavenFields>,
  false
> = {
  id: 'maven',
  monthlyDownloads: false,
  fields: mavenFields,
  presentation: {
    displayOrder: 40,
    label: 'Maven',
    showWhen: 'id',
    select: (p) => ({
      id: p.maven_id,
      url: p.maven_url,
      metrics: [
        { kind: 'number', icon: '📦', value: p.maven_dependent_project_count },
        { kind: 'date', value: p.maven_latest_release_published_at }
      ]
    }),
    href: mavenHref,
    install: (id) =>
      /^[\w.-]+:[\w.-]+$/.test(id)
        ? `<dependency>\n\t\t<groupId>${id.split(':')[0]}</groupId>\n\t\t<artifactId>${id.split(':')[1]}</artifactId>\n\t\t<version>[VERSION]</version>\n\t</dependency>`
        : ''
  }
}
