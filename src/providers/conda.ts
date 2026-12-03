import { z } from 'zod'
import type { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import {
  copyProject,
  maximum,
  mergeMetadata,
  monthly,
  monthsForRate
} from '../metadata.ts'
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

function condaFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    conda_id: nonEmptyStringSchema.optional(),
    conda_url: nonEmptyStringSchema.optional(),
    conda_total_downloads: count,
    conda_dependent_project_count: count,
    conda_latest_release_published_at: date.optional()
  }
}

export const condaDefinition: ProviderDefinition<
  'conda',
  ReturnType<typeof condaFields>,
  true
> = {
  id: 'conda',
  monthlyDownloads: true,
  fields: condaFields,
  enrich: (project, { http, now }) => enrich(project, http, now),
  presentation: {
    displayOrder: 20,
    label: 'Conda',
    showWhen: 'id',
    select: (p) => ({
      id: p.conda_id,
      url: p.conda_url,
      metrics: [
        { kind: 'number', icon: '📥', value: p.conda_total_downloads },
        { kind: 'number', icon: '📦', value: p.conda_dependent_project_count },
        { kind: 'date', value: p.conda_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://anaconda.org/${encoded}`),
    install: (id) =>
      `conda install -c ${id.includes('/') ? id.replace('/', ' ') : `anaconda ${id}`}`
  }
}

const condaSchema = z
  .object({
    name: z.string().optional(),
    summary: text,
    homepage: text,
    license: text,
    created_at: timestamp.nullish(),
    modified_at: timestamp.nullish(),
    versions: z.array(z.unknown()).optional(),
    files: z.array(z.object({ ndownloads: metric })).nullish()
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.summary !== undefined ||
      value.versions !== undefined ||
      value.files !== undefined
  )

async function enrich(
  project: Project,
  http: HttpClient,
  now: Date
): Promise<Project> {
  const rawId = nonEmptyStringSchema.parse(project.conda_id)
  const id = rawId.includes('/') ? rawId : `anaconda/${rawId}`
  if (id.split('/').length !== 2) throw new Error('Invalid Conda ID')
  const encoded = packageId(id, true)
  const p = copyProject(project)
  p.conda_url ||= `https://anaconda.org/${encoded}`
  const data = await http.getJson(
    `https://api.anaconda.org/package/${encoded}`,
    condaSchema
  )
  if (data) merge(p, data, now)
  return p
}

function merge(p: Project, data: z.infer<typeof condaSchema>, now: Date): void {
  mergeMetadata(p, {
    ...data,
    description: data.summary,
    updated_at: data.modified_at
  })
  if (data.modified_at) p.conda_latest_release_published_at = data.modified_at
  if (data.versions) maximum(p, 'release_count', data.versions.length)
  if (data.files) {
    p.conda_total_downloads = data.files.reduce(
      (sum, file) => sum + file.ndownloads,
      0
    )
    const months = monthsForRate(data.created_at, now)
    if (months)
      monthly(p, 'conda', Math.floor(p.conda_total_downloads / months))
  }
}
