import { z } from 'zod'
import type { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import { copyProject, mergeMetadata, monthly } from '../metadata.ts'
import { packageId } from './ids.ts'
import type { ProviderDefinition } from './types.ts'
import {
  metric,
  text,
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
      packageUrl(id, (encoded) => `https://pypi.org/project/${encoded}/`),
    install: (id) => `pip install ${id}`
  }
}

const pypiSchema = z.object({
  info: z.object({
    summary: text,
    home_page: text,
    license_expression: text,
    license: text
  })
})
const downloadsSchema = z.object({ data: z.object({ last_month: metric }) })

async function enrich(project: Project, http: HttpClient): Promise<Project> {
  const id = nonEmptyStringSchema.parse(project.pypi_id)
  const encoded = packageId(id)
  const p = copyProject(project)
  p.pypi_url ||= `https://pypi.org/project/${encoded}`
  const statsEncoded = packageId(id.toLowerCase().replace(/[-_.]+/g, '-'))
  const { info, downloads } = await collect(encoded, statsEncoded, http)
  if (info)
    mergeMetadata(p, {
      description: info.info.summary,
      homepage: info.info.home_page,
      license: info.info.license_expression || info.info.license
    })
  if (downloads) {
    p.pypi_monthly_downloads = downloads.data.last_month
    monthly(p, 'pypi', downloads.data.last_month)
  }
  return p
}

async function collect(
  encoded: string,
  statsEncoded: string,
  http: HttpClient
) {
  const info = await http.getJson(
    `https://pypi.org/pypi/${encoded}/json`,
    pypiSchema
  )
  const downloads = await http.getJson(
    `https://pypistats.org/api/packages/${statsEncoded}/recent`,
    downloadsSchema,
    { minimumIntervalMs: 1000 }
  )
  return { info, downloads }
}
