import { z } from 'zod'
import type { HttpClient } from '../shared/http.ts'
import { copyProject, mergeDate, monthly } from '../shared/merge.ts'
import type { Project } from '../model.ts'
import { metric, nonEmptyStringSchema, timestamp } from '../document/scalars.ts'
import {
  PackageProvider,
  type ProviderContext,
  type ProviderView
} from './provider.ts'

const npmName = z
  .string()
  .regex(/^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*$/)
  .refine((name) => name === name.trim())
const packageSchema = z
  .object({
    name: z.string().optional(),
    'dist-tags': z.object({ latest: z.string().optional() }).optional(),
    time: z.record(z.string(), z.unknown()).optional()
  })
  .refine((value) => Object.keys(value).length > 0)
const downloadsSchema = z.object({ downloads: metric })
const manifestSchema = z.object({
  name: npmName,
  private: z.unknown().optional()
})

function parseTime(value: unknown): string | undefined {
  if (value === undefined) return undefined
  const parsed = timestamp.safeParse(value)
  if (!parsed.success) throw new Error('Invalid registry npm timestamp')
  return parsed.data
}

/** Reads the root package.json name and keeps it only if npm knows it. */
export async function discoverNpm(
  text: string | undefined,
  http: HttpClient
): Promise<string | undefined> {
  if (!text) return undefined
  let manifest: unknown
  try {
    manifest = JSON.parse(text)
  } catch {
    return undefined
  }
  const parsed = manifestSchema.safeParse(manifest)
  if (!parsed.success || parsed.data.private === true) return undefined
  const id = parsed.data.name
  const info = await http.getJson(
    `https://registry.npmjs.org/${encodeURIComponent(id)}`,
    packageSchema.safeExtend({ name: npmName })
  )
  return info?.name === id ? info.name : undefined
}

export class NpmProvider extends PackageProvider {
  readonly id = 'npm'
  readonly label = 'npm'

  view(p: Project): ProviderView {
    return {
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
    }
  }

  protected pageUrl(encodedId: string): string {
    return `https://www.npmjs.com/package/${encodedId}`
  }

  async enrich(project: Project, { http }: ProviderContext): Promise<Project> {
    const id = nonEmptyStringSchema.parse(project.npm_id)
    if (id !== project.npm_id || !npmName.safeParse(id).success)
      throw new Error('Invalid npm ID')
    const encoded = encodeURIComponent(id)
    const p = copyProject(project)
    p.npm_url ||= `https://www.npmjs.com/package/${encoded}`
    const info = await http.getJson(
      `https://registry.npmjs.org/${encoded}`,
      packageSchema
    )
    if (info) {
      const version = info['dist-tags']?.latest
      mergeDate(p, 'created_at', parseTime(info.time?.created))
      mergeDate(p, 'updated_at', parseTime(info.time?.modified))
      const published = version ? parseTime(info.time?.[version]) : undefined
      if (published) p.npm_latest_release_published_at = published
    }
    const downloads = await http.getJson(
      `https://api.npmjs.org/downloads/point/last-month/${encoded}`,
      downloadsSchema
    )
    if (downloads) {
      p.npm_monthly_downloads = downloads.downloads
      monthly(p, 'npm', downloads.downloads)
    }
    return p
  }
}
