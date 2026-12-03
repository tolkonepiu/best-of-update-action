import { z } from 'zod'
import { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import { copyProject, mergeMetadata, monthly } from '../metadata.ts'
import { packageId } from './ids.ts'
import { metric, text, timestamp } from './schemas.ts'
import type { MetadataProvider } from './types.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function npmFields(date: z.ZodType<string>) {
  return {
    npm_id: nonEmptyStringSchema.optional(),
    npm_url: nonEmptyStringSchema.optional(),
    npm_monthly_downloads: nonNegativeNumberSchema.optional(),
    npm_dependent_project_count: nonNegativeNumberSchema.optional(),
    npm_latest_release_published_at: date.optional()
  }
}

export const npmDefinition: ProviderDefinition<
  'npm',
  ReturnType<typeof npmFields>,
  true
> = {
  id: 'npm',
  monthlyDownloads: true,
  fields: npmFields,
  create: ({ http }): MetadataProvider<Project, 'npm'> => new NpmProvider(http),
  presentation: {
    displayOrder: 30,
    label: 'npm',
    showWhen: 'id',
    select: (p) => ({
      id: p.npm_id,
      url: p.npm_url,
      metrics: [
        {
          kind: 'number',
          icon: '📥',
          value: p.npm_monthly_downloads,
          suffix: ' / month'
        },
        { kind: 'number', icon: '📦', value: p.npm_dependent_project_count },
        { kind: 'date', value: p.npm_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://www.npmjs.com/package/${encoded}`),
    install: (id) => `npm install ${id}`
  }
}

const packageSchema = z.object({
  name: z.string().optional(),
  description: text,
  homepage: text,
  license: z.union([z.string(), z.object({ type: text, url: text })]).nullish()
})
const npmSchema = packageSchema
  .extend({
    'dist-tags': z.object({ latest: z.string().optional() }).optional(),
    versions: z.record(z.string(), z.unknown()).optional(),
    time: z.record(z.string(), z.unknown()).optional()
  })
  .refine((value) => Object.keys(value).length > 0)
const downloadsSchema = z.object({ downloads: metric })

export class NpmProvider implements MetadataProvider {
  readonly id = 'npm'
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  supports(project: Project): boolean {
    return !!project.npm_id
  }

  async enrich(project: Project, _now: Date): Promise<Project> {
    if (!project.npm_id) return project
    if (!/^(?:@[^/]+\/)?[^/@]+$/.test(project.npm_id))
      throw new Error('Invalid npm ID')
    packageId(project.npm_id, true)
    const encoded = encodeURIComponent(project.npm_id)
    const p = copyProject(project)
    p.npm_url ||= `https://www.npmjs.com/package/${encoded}`
    const data = await this.collect(encoded)
    this.merge(p, data)
    return p
  }

  private async collect(encoded: string) {
    const raw = await this.http.getJson(
      `https://registry.npmjs.org/${encoded}`,
      npmSchema
    )
    const info = raw ? this.normalize(raw) : undefined
    const downloads = await this.http.getJson(
      `https://api.npmjs.org/downloads/point/last-month/${encoded}`,
      downloadsSchema
    )
    return { info, downloads }
  }

  private normalize(info: z.infer<typeof npmSchema>) {
    const version = info['dist-tags']?.latest
    const selected = version ? info.versions?.[version] : undefined
    const parsed = packageSchema
      .refine((value) => Object.keys(value).length > 0)
      .safeParse(selected === undefined ? info : selected)
    if (!parsed.success)
      throw new Error('Invalid registry npm selected version')
    return {
      latest: parsed.data,
      created: this.parseTime(info.time?.created),
      modified: this.parseTime(info.time?.modified),
      published: version ? this.parseTime(info.time?.[version]) : undefined
    }
  }

  private parseTime(value: unknown): string | undefined {
    if (value === undefined) return undefined
    const parsed = timestamp.safeParse(value)
    if (!parsed.success) throw new Error('Invalid registry npm timestamp')
    return parsed.data
  }

  private merge(
    p: Project,
    { info, downloads }: Awaited<ReturnType<NpmProvider['collect']>>
  ): void {
    if (info) {
      const { latest } = info
      mergeMetadata(p, {
        ...latest,
        license:
          typeof latest.license === 'string' ? latest.license : undefined,
        created_at: info.created,
        updated_at: info.modified
      })
      if (info.published) p.npm_latest_release_published_at = info.published
    }
    if (downloads) {
      p.npm_monthly_downloads = downloads.downloads
      monthly(p, 'npm', downloads.downloads)
    }
  }
}
