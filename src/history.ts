import { parse } from 'csv-parse/sync'
import { stringify } from 'csv-stringify/sync'
import type { Config, Project } from './model.ts'
import {
  historyCsvSchema,
  createHistoryRecordSchema
} from './schemas/history.ts'
import type { ProjectFor } from './schemas/project.ts'
import { providerDefinitions } from './providers/index.ts'
import type { ProviderDefinitions } from './providers/types.ts'

export interface Changes {
  added: Project[]
  up: Project[]
  down: Project[]
}

export function getChanges(
  currentVisible: Project[],
  previous: Project[],
  config: Config
): Changes {
  const old = new Map(
    previous.map((project) => [project.github_id.toLowerCase(), project])
  )
  for (const project of previous) {
    const alias = project.updated_github_id?.toLowerCase()
    if (alias && !old.has(alias)) old.set(alias, project)
  }
  const changes: Changes = { added: [], up: [], down: [] }
  for (const heading of currentVisible) {
    for (const project of [...(heading.projects ?? []), heading]) {
      if (
        project.resource ||
        project.ignore ||
        project.show === false ||
        project.metadata?.github_unavailable
      )
        continue
      const copy = { ...project }
      delete copy.trending
      delete copy.new_addition
      const match = old.get(project.github_id.toLowerCase())
      if (!match) changes.added.push({ ...copy, new_addition: true })
      else {
        const before = match.projectrank
        if (before === undefined || project.projectrank === undefined) continue
        const delta = project.projectrank - before
        if (delta && Math.abs(delta) <= 10)
          changes[delta > 0 ? 'up' : 'down'].push({ ...copy, trending: delta })
      }
    }
  }
  changes.up.sort((a, b) => b.trending! - a.trending!)
  changes.down.sort((a, b) => a.trending! - b.trending!)
  changes.up = changes.up.slice(0, config.max_trending_projects)
  changes.down = changes.down.slice(0, config.max_trending_projects)
  return changes
}

export function parseHistory(csv: string): Project[]
export function parseHistory<const D extends ProviderDefinitions>(
  csv: string,
  registry: D
): ProjectFor<D>[]
export function parseHistory(
  csv: string,
  registry: ProviderDefinitions = providerDefinitions
) {
  const historyRecordSchema = createHistoryRecordSchema(registry)
  const records = historyCsvSchema.parse(
    parse(csv, {
      columns: true,
      bom: true,
      skip_empty_lines: true
    })
  )
  return records.map((record) => {
    const output: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (
        !key ||
        /^Unnamed: \d+$/.test(key) ||
        key === 'projects' ||
        value === ''
      )
        continue
      output[key] = value
    }
    const project = historyRecordSchema.parse(output)
    project.name ??= project.github_id
    for (const key of Object.keys(project) as (keyof typeof project)[])
      if (project[key] === undefined) delete project[key]
    return project
  })
}

export function writeHistory(projects: Project[]): string {
  const records = projects.map(({ projects: _children, ...project }) =>
    Object.fromEntries(
      Object.entries(project).map(([key, value]) => [
        key,
        key === 'score' && typeof value === 'number'
          ? value.toFixed(1)
          : typeof value === 'object' && value !== null
            ? JSON.stringify(value, (_key, nested: unknown) =>
                nested !== null &&
                typeof nested === 'object' &&
                !Array.isArray(nested)
                  ? Object.fromEntries(
                      Object.entries(nested).sort(([left], [right]) =>
                        left < right ? -1 : left > right ? 1 : 0
                      )
                    )
                  : nested
              )
            : typeof value === 'boolean'
              ? String(value)
              : value
      ])
    )
  )
  const keys = new Set(records.flatMap((record) => Object.keys(record)))
  const columns = [
    'name',
    'projectrank',
    'show',
    ...[...keys]
      .filter((key) => !['name', 'projectrank', 'show'].includes(key))
      .sort()
  ]
  // Keep exact machine identities; consumers opening CSV in spreadsheets must import text columns as text.
  return stringify(records, { header: true, columns, record_delimiter: '\n' })
}
