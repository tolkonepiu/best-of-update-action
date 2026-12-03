import { z } from 'zod'
import type { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import { copyProject, mergeMetadata, monthly } from '../metadata.ts'
import { packageId } from './ids.ts'
import type { ProviderDefinition } from './types.ts'
import {
  metric,
  text,
  timestamp,
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function npmFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    npm_id: nonEmptyStringSchema.optional(),
    npm_url: nonEmptyStringSchema.optional(),
    npm_monthly_downloads: count,
    npm_dependent_project_count: count,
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
  enrich: (project, { http }) => enrich(project, http),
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

async function enrich(project: Project, http: HttpClient): Promise<Project> {
  const id = nonEmptyStringSchema.parse(project.npm_id)
  if (!/^(?:@[^/]+\/)?[^/@]+$/.test(id)) throw new Error('Invalid npm ID')
  packageId(id, true)
  const encoded = encodeURIComponent(id)
  const p = copyProject(project)
  p.npm_url ||= `https://www.npmjs.com/package/${encoded}`
  const data = await collect(encoded, http)
  merge(p, data)
  return p
}

async function collect(encoded: string, http: HttpClient) {
  const raw = await http.getJson(
    `https://registry.npmjs.org/${encoded}`,
    npmSchema
  )
  const info = raw ? normalize(raw) : undefined
  const downloads = await http.getJson(
    `https://api.npmjs.org/downloads/point/last-month/${encoded}`,
    downloadsSchema
  )
  return { info, downloads }
}

function normalize(info: z.infer<typeof npmSchema>) {
  const version = info['dist-tags']?.latest
  const selected = version ? info.versions?.[version] : undefined
  const parsed = packageSchema
    .refine((value) => Object.keys(value).length > 0)
    .safeParse(selected === undefined ? info : selected)
  if (!parsed.success) throw new Error('Invalid registry npm selected version')
  return {
    latest: parsed.data,
    created: parseTime(info.time?.created),
    modified: parseTime(info.time?.modified),
    published: version ? parseTime(info.time?.[version]) : undefined
  }
}

function parseTime(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const parsed = timestamp.safeParse(value)
  if (!parsed.success) throw new Error('Invalid registry npm timestamp')
  return parsed.data
}

function merge(
  p: Project,
  { info, downloads }: Awaited<ReturnType<typeof collect>>
): void {
  if (info) {
    const { latest } = info
    mergeMetadata(p, {
      ...latest,
      license: typeof latest.license === 'string' ? latest.license : undefined,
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
