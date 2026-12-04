import { parseDocument as parseYaml } from 'yaml'
import { z } from 'zod'
import {
  categorySchema,
  configurationSchema,
  labelSchema
} from './schemas/configuration.ts'
import { createProjectSchemas } from './schemas/project.ts'
import { providerDefinitions } from './providers/index.ts'
import type { ProviderDefinitions } from './providers/types.ts'
import type { Project, ProjectDocument, ProjectDocumentFor } from './model.ts'

export const defaultConfig = configurationSchema.parse({})

function createDocumentSchema(registry: ProviderDefinitions) {
  return z.strictObject({
    configuration: configurationSchema.prefault({}),
    projects: createProjectSchemas(registry).projects,
    categories: z.array(categorySchema).default([]),
    labels: z.array(labelSchema).default([])
  })
}

function assertUnique(values: string[], kind: string): void {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${kind} ID: ${value}`)
    seen.add(value)
  }
}

export function parseDocument(text: string): ProjectDocument
export function parseDocument<const D extends ProviderDefinitions>(
  text: string,
  registry: D
): ProjectDocumentFor<D>
export function parseDocument(
  text: string,
  registry: ProviderDefinitions = providerDefinitions
) {
  const yaml = parseYaml(text, { uniqueKeys: true })
  if (yaml.errors.length) {
    throw new Error(
      `Invalid YAML: ${yaml.errors.map((error) => error.message).join('; ')}`
    )
  }
  const document = createDocumentSchema(registry).parse(
    yaml.toJS({ maxAliasCount: 100 })
  )
  const { projects, categories, labels } = document
  assertUnique(
    categories.map((category) => category.category),
    'categories'
  )
  assertUnique(
    labels.map((label) => label.label),
    'labels'
  )
  if (!categories.some((category) => category.category === 'others')) {
    categories.push({ category: 'others', title: 'Others' })
  }
  const repoIds = new Set<string>()
  const groups = new Set<string>()
  const all: Project[] = []
  function collect(items: Project[], parentGroup?: string): void {
    for (const { projects: children, ...project } of items) {
      const groupId = project.group_id ?? parentGroup
      if (groupId !== undefined) project.group_id = groupId.toLowerCase()
      project.category ??= 'others'
      if (project.ignore) {
        all.push(project)
        if (project.group && project.group_id) groups.add(project.group_id)
        continue
      }
      const repoId = project.github_id.toLowerCase()
      if (repoIds.has(repoId))
        throw new Error(`Duplicate GitHub ID: ${project.github_id}`)
      repoIds.add(repoId)
      all.push(project)
      if (project.group) {
        if (!project.group_id)
          throw new Error(`Group ${project.github_id} requires group_id`)
        const id = project.group_id
        if (groups.has(id))
          throw new Error(`Duplicate group ID: ${project.group_id}`)
        groups.add(id)
      }
      collect(children ?? [], project.group ? project.group_id : parentGroup)
    }
  }
  collect(projects)
  for (const project of all) {
    if (project.ignore) continue
    if (project.group_id && !groups.has(project.group_id))
      throw new Error(`Missing group: ${project.group_id}`)
    if (
      project.category &&
      !categories.some((category) => category.category === project.category)
    )
      throw new Error(`Unknown category: ${project.category}`)
    for (const label of project.labels ?? []) {
      if (!labels.some((entry) => entry.label === label))
        throw new Error(`Unknown label: ${label}`)
    }
  }
  const ignoredCategories = new Set(
    categories
      .filter((category) => category.ignore)
      .map((category) => category.category)
  )
  const ignoredGroups = new Set(
    all
      .filter(
        (project) =>
          project.group &&
          (project.ignore || ignoredCategories.has(project.category!))
      )
      .map((project) => project.group_id)
  )
  for (const project of all) {
    if (
      ignoredCategories.has(project.category!) ||
      (project.group_id && ignoredGroups.has(project.group_id))
    )
      project.ignore = true
  }
  document.projects = all
  return document
}
