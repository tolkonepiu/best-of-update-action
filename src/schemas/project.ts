import { z } from 'zod'
import { providerDefinitions } from '../providers/index.ts'
import type { ProviderDefinitions, SchemaMode } from '../providers/types.ts'
import {
  collectProviderFields,
  createDownloadSourceSchema,
  type ProviderShape
} from '../providers/registry.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  yamlDateSchema
} from './scalars.ts'

export {
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  yamlDateSchema
} from './scalars.ts'

export const downloadSourceSchema =
  createDownloadSourceSchema(providerDefinitions)
export const releaseDownloadsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('complete'),
    total: nonNegativeNumberSchema,
    monthly: nonNegativeNumberSchema.optional()
  }),
  z.strictObject({ status: z.literal('incomplete') })
])

export const licenseInfoSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('spdx'),
    expression: nonEmptyStringSchema,
    raw: nonEmptyStringSchema,
    url: nonEmptyStringSchema.optional()
  }),
  z.strictObject({
    status: z.literal('custom'),
    raw: nonEmptyStringSchema,
    url: nonEmptyStringSchema
  }),
  z.strictObject({
    status: z.literal('unknown'),
    raw: nonEmptyStringSchema,
    url: nonEmptyStringSchema.optional()
  }),
  z.strictObject({
    status: z.literal('none'),
    url: nonEmptyStringSchema.optional()
  })
])

function createProjectMetadataSchema<D extends ProviderDefinitions>(
  registry: D
) {
  return z.looseObject({
    monthly_download_sources: z
      .partialRecord(
        createDownloadSourceSchema(registry),
        nonNegativeNumberSchema
      )
      .optional(),
    dockerhub_star_contribution: nonNegativeNumberSchema.optional(),
    github_release_downloads_incomplete: z.boolean().optional(),
    github_unavailable: z.enum(['not_found', 'blocked']).optional(),
    github_block_reason: z.enum(['dmca', 'tos', 'legal', 'other']).optional(),
    stale_fields: z.array(nonEmptyStringSchema).optional(),
    stale_reason: nonEmptyStringSchema.optional(),
    commercial: z.boolean().optional()
  })
}

export const projectMetadataSchema =
  createProjectMetadataSchema(providerDefinitions)

function commonFields(dateSchema: z.ZodType<string>) {
  const text = nonEmptyStringSchema.optional()
  const count = nonNegativeNumberSchema.optional()
  const date = dateSchema.optional()
  const flag = z.boolean().optional()
  return {
    name: nonEmptyStringSchema,
    description: text,
    category: text,
    labels: z.array(nonEmptyStringSchema).optional(),
    homepage: text,
    docs_url: text,
    license: text,
    license_url: text,
    license_scope: text,
    license_note: text,
    license_info: licenseInfoSchema.optional(),
    resource: flag,
    group: flag,
    group_id: text,
    show: flag,
    ignore: flag,
    created_at: date,
    updated_at: date,
    last_commit_pushed_at: date,
    star_count: count,
    commit_count: count,
    recent_commit_count: count,
    pr_count: count,
    dependent_project_count: count,
    contributor_count: count,
    fork_count: count,
    watchers_count: count,
    monthly_downloads: count,
    open_issue_count: count,
    closed_issue_count: count,
    release_count: count,
    latest_stable_release_published_at: date,
    latest_stable_release_number: text,
    projectrank: z.number().optional(),
    projectrank_placing: count,
    trending: z.number().optional(),
    new_addition: flag,
    archived: flag,
    disabled: flag,
    helm_id: text,
    helm_url: text,
    brew_id: text,
    brew_url: text,
    apt_id: text,
    apt_url: text,
    yum_id: text,
    yum_url: text,
    snap_id: text,
    snap_url: text,
    dnf_id: text,
    dnf_url: text,
    yay_id: text,
    yay_url: text
  }
}

type KnownDefinitions<D extends ProviderDefinitions> =
  string extends D[number]['id'] ? typeof providerDefinitions : D

type CombinedShape<D extends ProviderDefinitions> = ReturnType<
  typeof commonFields
> &
  ProviderShape<KnownDefinitions<D>> & {
    metadata: z.ZodOptional<
      ReturnType<typeof createProjectMetadataSchema<KnownDefinitions<D>>>
    >
  }

export type ProjectShape<D extends ProviderDefinitions> = {
  [K in keyof CombinedShape<D>]: CombinedShape<D>[K]
}

export type ProjectFor<D extends ProviderDefinitions> = z.infer<
  z.ZodObject<ProjectShape<D>>
> & {
  projects?: ProjectFor<D>[]
}

// History supplies its pandas-compatible timestamp schema after decoding CSV values.
export function projectFields(
  date: z.ZodType<string>
): ProjectShape<typeof providerDefinitions>
export function projectFields<const D extends ProviderDefinitions>(
  date: z.ZodType<string>,
  registry: D,
  mode?: SchemaMode
): ProjectShape<D>
export function projectFields(
  date: z.ZodType<string>,
  registry: ProviderDefinitions = providerDefinitions,
  mode: SchemaMode = 'input'
): z.ZodRawShape {
  const common = commonFields(date)
  const providers = collectProviderFields(registry, date, mode)
  for (const key of Object.keys(providers)) {
    if (Object.hasOwn(common, key) || key === 'metadata' || key === 'projects')
      throw new Error(`Provider field collides with core field: ${key}`)
  }
  return {
    ...common,
    ...providers,
    metadata: createProjectMetadataSchema(registry).optional()
  }
}

export function createProjectSchemas<const D extends ProviderDefinitions>(
  registry: D
): {
  fields: z.ZodObject<ProjectShape<D>>
  project: z.ZodType<ProjectFor<D>>
  projects: z.ZodType<ProjectFor<D>[]>
} {
  const shape = projectFields(yamlDateSchema, registry)
  const fields = z.object(shape) as z.ZodObject<ProjectShape<D>>
  const project = z.strictObject({
    ...shape,
    projects: z.lazy(() => projects).optional()
  }) as unknown as z.ZodType<ProjectFor<D>>
  // Ignored records are removed before any metadata validation, including nested groups.
  const projects: z.ZodType<ProjectFor<D>[]> = z
    .array(z.union([z.looseObject({ ignore: z.literal(true) }), project]))
    .transform((items) =>
      items.filter(
        (item): item is ProjectFor<D> =>
          !('ignore' in item) || item.ignore !== true
      )
    )
  return { fields, project, projects }
}

export const projectShape = projectFields(yamlDateSchema)
const defaultSchemas = createProjectSchemas(providerDefinitions)
export const projectFieldsSchema = defaultSchemas.fields
export const projectSchema = defaultSchemas.project
export const projectListSchema = defaultSchemas.projects
