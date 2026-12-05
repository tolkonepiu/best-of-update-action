import { parseDocument as parseYaml } from 'yaml'
import { z } from 'zod'
import type { Project, ProjectDocument } from '../model.ts'
import {
  categorySchema,
  configurationSchema,
  labelSchema
} from './configuration.ts'
import { projectSchema } from './project.ts'

const documentSchema = z.strictObject({
  configuration: configurationSchema.prefault({}),
  projects: z.array(projectSchema),
  categories: z.array(categorySchema).default([]),
  labels: z.array(labelSchema).default([])
})

function uniqueSet(values: string[], kind: string): Set<string> {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${kind} ID: ${value}`)
    seen.add(value)
  }
  return seen
}

/** Flattens nested group entries and resolves inherited group IDs. */
function flatten(items: Project[], parentGroup?: string): Project[] {
  return items.flatMap(({ projects: children, ...project }) => {
    const groupId = project.group_id ?? parentGroup
    if (groupId !== undefined) project.group_id = groupId.toLowerCase()
    project.category ??= 'others'
    return [
      project,
      ...flatten(children ?? [], project.group ? project.group_id : parentGroup)
    ]
  })
}

function documentErrors(error: z.ZodError): string {
  return `Invalid projects file (${error.issues.length} issues):\n${z.prettifyError(error)}`
}

/** Parses and validates a projects YAML document into a flat project list. */
export function parseDocument(text: string): ProjectDocument {
  const yaml = parseYaml(text, { uniqueKeys: true })
  if (yaml.errors.length) {
    throw new Error(
      `Invalid YAML: ${yaml.errors.map((error) => error.message).join('; ')}`
    )
  }
  const parsed = documentSchema.safeParse(yaml.toJS({ maxAliasCount: 100 }))
  if (!parsed.success) throw new Error(documentErrors(parsed.error))
  const document = parsed.data
  const { categories, labels } = document
  const categoryIds = uniqueSet(
    categories.map((category) => category.category),
    'categories'
  )
  const labelIds = uniqueSet(
    labels.map((label) => label.label),
    'labels'
  )
  if (!categoryIds.has('others')) {
    categories.push({ category: 'others', title: 'Others' })
    categoryIds.add('others')
  }

  const projects = flatten(document.projects)
  const repoIds = new Set<string>()
  const groups = new Set<string>()
  for (const project of projects) {
    const repoId = project.github_id.toLowerCase()
    if (repoIds.has(repoId))
      throw new Error(`Duplicate GitHub ID: ${project.github_id}`)
    repoIds.add(repoId)
    if (!project.group) continue
    if (!project.group_id)
      throw new Error(`Group ${project.github_id} requires group_id`)
    if (groups.has(project.group_id))
      throw new Error(`Duplicate group ID: ${project.group_id}`)
    groups.add(project.group_id)
  }
  for (const project of projects) {
    if (project.group_id && !groups.has(project.group_id))
      throw new Error(`Missing group: ${project.group_id}`)
    if (project.category && !categoryIds.has(project.category))
      throw new Error(`Unknown category: ${project.category}`)
    for (const label of project.labels ?? [])
      if (!labelIds.has(label)) throw new Error(`Unknown label: ${label}`)
  }
  return { ...document, projects }
}
