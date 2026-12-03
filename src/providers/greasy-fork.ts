import { z } from 'zod'
import { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import { copyProject, mergeMetadata, validUrl } from '../metadata.ts'
import { packageId } from './ids.ts'
import { metric, text, timestamp } from './schemas.ts'
import type { MetadataProvider } from './types.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function greasyForkFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  return {
    greasy_fork_id: nonEmptyStringSchema.optional(),
    greasy_fork_url: nonEmptyStringSchema.optional(),
    greasy_fork_code_url: nonEmptyStringSchema.optional(),
    greasy_fork_total_installs: nonNegativeNumberSchema.optional(),
    greasy_fork_fan_score: (mode === 'history'
      ? z.number()
      : nonNegativeNumberSchema
    ).optional(),
    greasy_fork_latest_release_published_at: date.optional()
  }
}

export const greasyForkDefinition: ProviderDefinition<
  'greasy_fork',
  ReturnType<typeof greasyForkFields>,
  false
> = {
  id: 'greasy_fork',
  monthlyDownloads: false,
  fields: greasyForkFields,
  create: ({ http }): MetadataProvider<Project, 'greasy_fork'> =>
    new GreasyForkProvider(http),
  presentation: {
    displayOrder: 80,
    label: 'Greasy Fork',
    showWhen: 'id',
    select: (p) => ({
      id: p.greasy_fork_id,
      url: p.greasy_fork_url,
      installUrl: p.greasy_fork_code_url,
      metrics: [
        {
          kind: 'number',
          icon: '📥',
          value: p.greasy_fork_total_installs,
          suffix: ' (total)'
        },
        { kind: 'number', icon: '🌟', value: p.greasy_fork_fan_score }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://greasyfork.org/scripts/${encoded}`)
  }
}

const scriptSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    name: text,
    description: text,
    homepage: text,
    license: text,
    code_url: text,
    created_at: timestamp.nullish(),
    code_updated_at: timestamp.nullish(),
    total_installs: metric.optional(),
    fan_score: z.number().finite().optional()
  })
  .refine(
    (value) =>
      value.id !== undefined ||
      value.name !== undefined ||
      value.total_installs !== undefined ||
      value.fan_score !== undefined
  )

export class GreasyForkProvider implements MetadataProvider {
  readonly id = 'greasy_fork'
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  supports(project: Project): boolean {
    return !!project.greasy_fork_id
  }

  async enrich(project: Project, _now: Date): Promise<Project> {
    if (!project.greasy_fork_id) return project
    if (!/^\d+(?:-[\w-]+)?$/.test(project.greasy_fork_id))
      throw new Error('Invalid Greasy Fork ID')
    const encoded = packageId(project.greasy_fork_id)
    const p = copyProject(project)
    p.greasy_fork_url ||= `https://greasyfork.org/scripts/${encoded}`
    const data = await this.http.getJson(
      `https://greasyfork.org/scripts/${encoded}.json`,
      scriptSchema
    )
    if (data) this.merge(p, data)
    return p
  }

  private merge(p: Project, data: z.infer<typeof scriptSchema>): void {
    mergeMetadata(p, { ...data, updated_at: data.code_updated_at })
    if (validUrl(data.code_url)) p.greasy_fork_code_url = data.code_url
    if (data.total_installs !== undefined)
      p.greasy_fork_total_installs = data.total_installs
    if (data.fan_score !== undefined) p.greasy_fork_fan_score = data.fan_score
  }
}
