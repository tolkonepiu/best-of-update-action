import { parse } from 'smol-toml'
import { z } from 'zod'
import type { HttpClient } from '../shared/http.ts'
import { copyProject, monthly } from '../shared/merge.ts'
import type { Project } from '../model.ts'
import { metric, nonEmptyStringSchema } from '../document/scalars.ts'
import {
  PackageProvider,
  encodePackageId,
  type ProviderContext,
  type ProviderView
} from './provider.ts'

const pypiName = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/)
  .refine((name) => name === name.trim())
const packageSchema = z.object({ info: z.object({ name: pypiName }) })
const downloadsSchema = z.object({ data: z.object({ last_month: metric }) })
const manifestSchema = z.object({
  project: z.object({ name: z.unknown().optional() }).optional(),
  tool: z
    .object({ poetry: z.object({ name: z.unknown().optional() }).optional() })
    .optional()
})

/** PEP 503 normalized project name. */
function normalizeName(id: string): string {
  return id.toLowerCase().replace(/[-_.]+/g, '-')
}

/** Reads the root pyproject.toml name and keeps it only if PyPI knows it. */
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
    packageSchema
  )
  return info && normalizeName(info.info.name) === normalizeName(candidate.data)
    ? info.info.name
    : undefined
}

export class PypiProvider extends PackageProvider {
  readonly id = 'pypi'
  readonly label = 'PyPi'

  view(p: Project): ProviderView {
    return {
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
    }
  }

  protected pageUrl(encodedId: string): string {
    return `https://pypi.org/project/${encodedId}/`
  }

  async enrich(project: Project, { http }: ProviderContext): Promise<Project> {
    const id = nonEmptyStringSchema.parse(project.pypi_id)
    const p = copyProject(project)
    p.pypi_url ||= `https://pypi.org/project/${encodePackageId(id)}`
    const downloads = await http.getJson(
      `https://pypistats.org/api/packages/${encodePackageId(normalizeName(id))}/recent`,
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
}
