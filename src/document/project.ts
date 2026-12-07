import { z } from 'zod'
import {
  githubIdSchema,
  historyDateSchema,
  historyField,
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  yamlDateSchema,
  type SchemaMode
} from './scalars.ts'

export { nonEmptyStringSchema, nonNegativeNumberSchema, yamlDateSchema }

export const downloadSourceSchema = z.enum([
  'github',
  'npm',
  'pypi',
  'dockerhub'
])

function metadataSchema(mode: SchemaMode) {
  const downloads = z
    .partialRecord(downloadSourceSchema, nonNegativeNumberSchema)
    .optional()
  return z.looseObject({
    // History may contain sources from older versions; drop them instead of failing.
    monthly_download_sources:
      mode === 'history'
        ? z.preprocess(
            (value) =>
              value !== null &&
              typeof value === 'object' &&
              !Array.isArray(value)
                ? Object.fromEntries(
                    Object.entries(value).filter(
                      ([key]) => downloadSourceSchema.safeParse(key).success
                    )
                  )
                : value,
            downloads
          )
        : downloads,
    dockerhub_star_contribution: nonNegativeNumberSchema.optional(),
    github_contributors_overflow: z
      .object({
        repository_id: nonEmptyStringSchema,
        checked_at: z.iso.datetime()
      })
      .optional(),
    github_unavailable: z.enum(['not_found', 'blocked']).optional(),
    github_block_reason: z.enum(['dmca', 'tos', 'legal', 'other']).optional(),
    commercial: z.boolean().optional()
  })
}

function projectShape(mode: SchemaMode) {
  const text = nonEmptyStringSchema.optional()
  const date = (
    mode === 'history' ? historyDateSchema : yamlDateSchema
  ).optional()
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  const signed = historyField(z.number().optional(), mode, 'number')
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
    license: text,
    license_url: text,
    license_scope: text,
    license_note: text,
    resource: flag,
    monorepo: flag,
    group: flag,
    group_id: text,
    show: flag,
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
    projectrank: signed,
    score: count,
    projectrank_placing: count,
    trending: signed,
    new_addition: flag,
    archived: flag,
    // GitHub
    github_url: text,
    github_release_downloads: count,
    github_dependent_project_count: count,
    // npm
    npm_id: text,
    npm_url: text,
    npm_monthly_downloads: count,
    npm_dependent_project_count: count,
    npm_latest_release_published_at: date,
    // PyPI
    pypi_id: text,
    pypi_url: text,
    pypi_monthly_downloads: count,
    pypi_dependent_project_count: count,
    pypi_latest_release_published_at: date,
    // Docker Hub
    dockerhub_id: text,
    dockerhub_url: text,
    dockerhub_pulls: count,
    dockerhub_stars: count,
    dockerhub_latest_release_published_at: date,
    metadata: historyField(metadataSchema(mode).optional(), mode, 'json')
  }
}

/** Every field a project can carry, including collected metrics. */
export const projectFieldsSchema = z.object(projectShape('input'))

/** A CSV history row; unknown (retired) columns are dropped. */
export const historyRecordSchema = z.object(projectShape('history'))

export const projectMetadataSchema = metadataSchema('input')

export type Project = z.infer<typeof projectFieldsSchema> & {
  projects?: Project[]
}

// Collected from GitHub or package discovery, never configured by hand.
const derivedFields = [
  'npm_id',
  'pypi_id',
  'homepage',
  'license',
  'license_url'
] as const

const optionalText = z.preprocess(
  (value) =>
    value === null || (typeof value === 'string' && !value.trim())
      ? undefined
      : value,
  nonEmptyStringSchema.optional()
)

/** A project entry as written in projects YAML. */
export const projectSchema: z.ZodType<Project> = z
  .strictObject({
    ...projectFieldsSchema.omit(
      Object.fromEntries(derivedFields.map((field) => [field, true])) as {
        [K in (typeof derivedFields)[number]]: true
      }
    ).shape,
    name: optionalText,
    description: optionalText,
    get projects() {
      return z.array(projectSchema).optional()
    }
  })
  .transform((project) => ({
    ...project,
    name: project.name ?? project.github_id
  }))
