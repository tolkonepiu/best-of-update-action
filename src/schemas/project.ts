import { z } from 'zod'
import { providerDefinitions } from '../providers/index.ts'
import type { ProviderDefinitions, SchemaMode } from '../providers/types.ts'
import {
  collectProviderFields,
  createDownloadSourceSchema,
  type ProviderShape
} from '../providers/registry.ts'
import {
  githubIdSchema,
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  yamlDateSchema,
  historyField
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
    github_unavailable: z.enum(['not_found', 'blocked']).optional(),
    github_block_reason: z.enum(['dmca', 'tos', 'legal', 'other']).optional(),
    commercial: z.boolean().optional()
  })
}

export const projectMetadataSchema =
  createProjectMetadataSchema(providerDefinitions)

function metadataField<D extends ProviderDefinitions>(
  registry: D,
  mode: SchemaMode
) {
  return historyField(
    createProjectMetadataSchema(registry).optional(),
    mode,
    'json'
  )
}

function commonFields(dateSchema: z.ZodType<string>, mode: SchemaMode) {
  const text = nonEmptyStringSchema.optional()
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  const date = dateSchema.optional()
  const flag = historyField(z.boolean().optional(), mode, 'boolean')
  return {
    github_id: githubIdSchema,
    updated_github_id: githubIdSchema.optional(),
    name: text,
    description: text,
    category: text,
    labels: historyField(
      z.array(nonEmptyStringSchema).optional(),
      mode,
      'labels'
    ),
    homepage: text,
    docs_url: text,
    license: text,
    license_url: text,
    license_scope: text,
    license_note: text,
    license_info: historyField(licenseInfoSchema.optional(), mode, 'json'),
    resource: flag,
    monorepo: flag,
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
    projectrank: historyField(z.number().optional(), mode, 'number'),
    score: count,
    projectrank_placing: count,
    trending: historyField(z.number().optional(), mode, 'number'),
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
    metadata: ReturnType<typeof metadataField<KnownDefinitions<D>>>
  }

export type ProjectShape<D extends ProviderDefinitions> = {
  [K in keyof CombinedShape<D>]: CombinedShape<D>[K]
}

// Infer core fields separately to keep generic provider unions tractable.
export type ProjectFor<D extends ProviderDefinitions> = z.infer<
  z.ZodObject<ReturnType<typeof commonFields>>
> &
  z.infer<
    z.ZodObject<
      ProviderShape<KnownDefinitions<D>> & {
        metadata: ReturnType<typeof metadataField<KnownDefinitions<D>>>
      }
    >
  > & {
    projects?: ProjectFor<D>[]
  }

// Field factories own their CSV representations; YAML stays strict.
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
  const common = commonFields(date, mode)
  const providers = collectProviderFields(registry, date, mode)
  for (const key of Object.keys(providers)) {
    if (Object.hasOwn(common, key) || key === 'metadata' || key === 'projects')
      throw new Error(`Provider field collides with core field: ${key}`)
  }
  return {
    ...common,
    ...providers,
    metadata: metadataField(registry, mode)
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
  const project = (
    z
      .strictObject({
        ...shape,
        projects: z.lazy(() => projects).optional()
      })
      .omit({
        homepage: true,
        license: true,
        license_url: true
      }) as unknown as z.ZodType<ProjectFor<D>>
  ).transform((item) => ({
    ...item,
    name: item.name ?? item.github_id
  }))
  // Keep only ignored group identities for propagation; their metadata is never validated.
  const projects: z.ZodType<ProjectFor<D>[]> = z
    .array(
      z.union([
        z.looseObject({ github_id: githubIdSchema, ignore: z.literal(true) }),
        project
      ])
    )
    .transform((items) =>
      items.flatMap((item) => {
        if (!('ignore' in item) || item.ignore !== true)
          return [item as ProjectFor<D>]
        if (
          'group' in item &&
          item.group === true &&
          'group_id' in item &&
          typeof item.group_id === 'string'
        )
          return [
            {
              github_id: item.github_id,
              group: true,
              group_id: item.group_id,
              ignore: true
            } as unknown as ProjectFor<D>
          ]
        return []
      })
    )
  return { fields, project, projects }
}

const defaultSchemas = createProjectSchemas(providerDefinitions)
export const projectFieldsSchema = defaultSchemas.fields
export const projectSchema = defaultSchemas.project
