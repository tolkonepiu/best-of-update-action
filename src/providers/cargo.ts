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

function cargoFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    cargo_id: nonEmptyStringSchema.optional(),
    cargo_url: nonEmptyStringSchema.optional(),
    cargo_monthly_downloads: count,
    cargo_total_downloads: count,
    cargo_dependent_project_count: count,
    cargo_latest_release_published_at: date.optional()
  }
}

export const cargoDefinition: ProviderDefinition<
  'cargo',
  ReturnType<typeof cargoFields>,
  true
> = {
  id: 'cargo',
  monthlyDownloads: true,
  fields: cargoFields,
  enrich: (project, { http }) => enrich(project, http),
  presentation: {
    displayOrder: 60,
    label: 'Cargo',
    showWhen: 'id',
    select: (p) => ({
      id: p.cargo_id,
      url: p.cargo_url,
      metrics: [
        {
          kind: 'number',
          icon: '📥',
          value: p.cargo_monthly_downloads,
          suffix: ' / month'
        },
        { kind: 'number', icon: '📦', value: p.cargo_dependent_project_count },
        { kind: 'date', value: p.cargo_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://crates.io/crates/${encoded}`),
    install: (id) => `cargo install ${id}`
  }
}

const cargoSchema = z.object({
  crate: z
    .object({
      id: z.string().optional(),
      name: z.string().optional(),
      description: text,
      homepage: text,
      created_at: timestamp.nullish(),
      updated_at: timestamp.nullish(),
      downloads: metric.optional(),
      recent_downloads: metric.optional()
    })
    .refine(
      (value) =>
        value.id !== undefined ||
        value.name !== undefined ||
        value.downloads !== undefined ||
        value.recent_downloads !== undefined
    ),
  versions: z.array(z.unknown()).optional()
})
const versionSchema = z.object({ license: text })

async function enrich(project: Project, http: HttpClient): Promise<Project> {
  const encoded = packageId(nonEmptyStringSchema.parse(project.cargo_id))
  const p = copyProject(project)
  p.cargo_url ||= `https://crates.io/crates/${encoded}`
  const data = await http.getJson(
    `https://crates.io/api/v1/crates/${encoded}`,
    cargoSchema
  )
  if (data) merge(p, data)
  return p
}

function merge(p: Project, data: z.infer<typeof cargoSchema>): void {
  const selected = data.versions?.[0]
  const parsed =
    selected === undefined ? undefined : versionSchema.safeParse(selected)
  if (parsed && !parsed.success)
    throw new Error('Invalid registry Cargo selected version')
  mergeMetadata(p, { ...data.crate, license: parsed?.data?.license })
  if (data.crate.downloads !== undefined)
    p.cargo_total_downloads = data.crate.downloads
  if (data.crate.recent_downloads !== undefined) {
    p.cargo_monthly_downloads = data.crate.recent_downloads / 3
    monthly(p, 'cargo', p.cargo_monthly_downloads)
  }
}
