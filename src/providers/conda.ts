import { z } from 'zod'
import { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import {
  copyProject,
  maximum,
  mergeMetadata,
  monthly,
  monthsSince
} from '../metadata.ts'
import { packageId } from './ids.ts'
import { metric, text, timestamp } from './schemas.ts'
import type { MetadataProvider } from './types.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function condaFields(date: z.ZodType<string>) {
  return {
    conda_id: nonEmptyStringSchema.optional(),
    conda_url: nonEmptyStringSchema.optional(),
    conda_total_downloads: nonNegativeNumberSchema.optional(),
    conda_dependent_project_count: nonNegativeNumberSchema.optional(),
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
  create: ({ http }): MetadataProvider<Project, 'conda'> =>
    new CondaProvider(http),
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

export class CondaProvider implements MetadataProvider {
  readonly id = 'conda'
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  supports(project: Project): boolean {
    return !!project.conda_id
  }

  async enrich(project: Project, now: Date): Promise<Project> {
    if (!project.conda_id) return project
    const id = project.conda_id.includes('/')
      ? project.conda_id
      : `anaconda/${project.conda_id}`
    if (id.split('/').length !== 2) throw new Error('Invalid Conda ID')
    const encoded = packageId(id, true)
    const p = copyProject(project)
    p.conda_url ||= `https://anaconda.org/${encoded}`
    const data = await this.http.getJson(
      `https://api.anaconda.org/package/${encoded}`,
      condaSchema
    )
    if (data) this.merge(p, data, now)
    return p
  }

  private merge(
    p: Project,
    data: z.infer<typeof condaSchema>,
    now: Date
  ): void {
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
      const months = monthsSince(data.created_at, now)
      if (months)
        monthly(p, 'conda', Math.floor(p.conda_total_downloads / months))
    }
  }
}
