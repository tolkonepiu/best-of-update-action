import { z } from 'zod'
import { defaultAllowedLicenses } from '../licenses.ts'
import { nonEmptyStringSchema, nonNegativeNumberSchema } from './project.ts'

export const configurationSchema = z.strictObject({
  project_inactive_months: nonNegativeNumberSchema.default(6),
  project_dead_months: nonNegativeNumberSchema.default(12),
  project_new_months: nonNegativeNumberSchema.default(6),
  min_projectrank: nonNegativeNumberSchema.default(12),
  projectrank_popularity_weight: nonNegativeNumberSchema.default(2),
  projectrank_adoption_weight: nonNegativeNumberSchema.default(1),
  projectrank_maintenance_weight: nonNegativeNumberSchema.default(1),
  projectrank_community_weight: nonNegativeNumberSchema.default(1),
  projectrank_quality_weight: nonNegativeNumberSchema.default(0.75),
  projectrank_maintenance_cap: nonNegativeNumberSchema.default(3),
  projectrank_community_cap: nonNegativeNumberSchema.default(2),
  min_stars: nonNegativeNumberSchema.default(100),
  require_license: z.boolean().default(true),
  require_repo: z.boolean().default(false),
  require_homepage: z.boolean().default(true),
  use_homepage: z.boolean().default(false),
  hide_archived: z.boolean().default(false),
  output_file: nonEmptyStringSchema.default('README.md'),
  projects_history_folder: nonEmptyStringSchema.nullable().default('history'),
  markdown_header_file: nonEmptyStringSchema.optional(),
  markdown_footer_file: nonEmptyStringSchema.optional(),
  generate_install_hints: z.boolean().default(true),
  generate_toc: z.boolean().default(true),
  category_heading: z.enum(['simple', 'robust']).default('simple'),
  generate_legend: z.boolean().default(true),
  sort_by: z.enum(['projectrank', 'star_count']).default('projectrank'),
  max_trending_projects: nonNegativeNumberSchema.default(5),
  hide_empty_categories: z.boolean().default(false),
  max_description_length: nonNegativeNumberSchema.default(55),
  min_description_length: nonNegativeNumberSchema.default(10),
  ascii_description: z.boolean().default(true),
  hide_project_license: z.boolean().default(false),
  show_labels_in_legend: z.boolean().default(true),
  hide_license_risk: z.boolean().default(false),
  extension_script: z
    .null({
      error:
        'extension_script is removed; migrate Python extensions into this TypeScript action'
    })
    .default(null),
  output_generator: z.literal('markdown-list').default('markdown-list'),
  allowed_licenses: z
    .array(nonEmptyStringSchema)
    .default(() => [...defaultAllowedLicenses])
})

export const categorySchema = z.strictObject({
  category: nonEmptyStringSchema,
  title: nonEmptyStringSchema,
  subtitle: nonEmptyStringSchema.optional(),
  ignore: z.boolean().optional()
})

export const labelSchema = z.strictObject({
  label: nonEmptyStringSchema,
  name: nonEmptyStringSchema.optional(),
  image: nonEmptyStringSchema.optional(),
  description: nonEmptyStringSchema.optional(),
  ignore: z.boolean().optional(),
  url: nonEmptyStringSchema.optional()
})
