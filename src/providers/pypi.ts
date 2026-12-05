import { z } from 'zod'
import { parse } from 'smol-toml'
import type { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import { copyProject, monthly } from '../metadata.ts'
import { packageId } from './ids.ts'
import type { ProviderDefinition } from './types.ts'
import {
  metric,
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function pypiFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    pypi_id: nonEmptyStringSchema.optional(),
    pypi_url: nonEmptyStringSchema.optional(),
    pypi_monthly_downloads: count,
    pypi_dependent_project_count: count,
    pypi_latest_release_published_at: date.optional()
  }
}

export const pypiDefinition: ProviderDefinition<
  'pypi',
  ReturnType<typeof pypiFields>,
  true
> = {
  id: 'pypi',
  monthlyDownloads: true,
  fields: pypiFields,
  enrich: (project, { http }) => enrich(project, http),
  presentation: {
    displayOrder: 10,
    label: 'PyPi',
    showWhen: 'id',
    select: (p) => ({
      id: p.pypi_id,
      url: p.pypi_url,
      metrics: [
        {
          kind: 'number',
          icon: '📥',
          value: p.pypi_monthly_downloads,
          suffix: ' / month'
        },
        { kind: 'number', icon: '📦', value: p.pypi_dependent_project_count },
        { kind: 'date', value: p.pypi_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://pypi.org/project/${encoded}/`)
  }
}

const downloadsSchema = z.object({ data: z.object({ last_month: metric }) })
const pypiName = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/)
  .refine((name) => name === name.trim())
const pypiSchema = z.object({ info: z.object({ name: pypiName }) })
const manifestSchema = z.object({
  project: z.object({ name: z.unknown().optional() }).optional(),
  tool: z
    .object({ poetry: z.object({ name: z.unknown().optional() }).optional() })
    .optional()
})

export async function discoverPypi(
  text: string | undefined,
  http: HttpClient
): Promise<string | undefined> {
  if (!text) return undefined
  let manifest: unknown
  try {
    manifest = parse(text)
  } catch {
    return undefined
  }
  const parsed = manifestSchema.safeParse(manifest)
  if (!parsed.success) return undefined
  const candidate = pypiName.safeParse(
    parsed.data.project?.name ?? parsed.data.tool?.poetry?.name
  )
  if (!candidate.success) return undefined
  const info = await http.getJson(
    `https://pypi.org/pypi/${encodeURIComponent(candidate.data)}/json`,
    pypiSchema
  )
  return info && normalizeName(info.info.name) === normalizeName(candidate.data)
    ? info.info.name
    : undefined
}

function normalizeName(id: string): string {
  return id.toLowerCase().replace(/[-_.]+/g, '-')
}

async function enrich(project: Project, http: HttpClient): Promise<Project> {
  const id = nonEmptyStringSchema.parse(project.pypi_id)
  const encoded = packageId(id)
  const p = copyProject(project)
  p.pypi_url ||= `https://pypi.org/project/${encoded}`
  const statsEncoded = packageId(normalizeName(id))
  const downloads = await http.getJson(
    `https://pypistats.org/api/packages/${statsEncoded}/recent`,
    downloadsSchema,
    // Conservative margin for observed rate limits and window jitter.
    { minimumIntervalMs: 1100 }
  )
  if (downloads) {
    p.pypi_monthly_downloads = downloads.data.last_month
    monthly(p, 'pypi', downloads.data.last_month)
  }
  return p
}
