import { parse } from 'csv-parse/sync'
import { stringify } from 'csv-stringify/sync'
import type { Config, Project } from './model.ts'
import { z } from 'zod'
import {
  historyCsvSchema,
  createHistoryRecordSchema,
  historyDateSchema
} from './schemas/history.ts'
import { projectFields, type ProjectFor } from './schemas/project.ts'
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
    previous.map((project) => [project.name, project.projectrank])
  )
  const changes: Changes = { added: [], up: [], down: [] }
  const seen = new Set<string>()
  function collect(projects: Project[]): void {
    for (const project of projects) {
      if (project.ignore || project.show === false || seen.has(project.name))
        continue
      seen.add(project.name)
      collect(project.projects ?? [])
      if (project.resource) continue
      const { projects: children, ...fields } = project
      const copy = {
        ...fields,
        ...(children
          ? {
              projects: children
                .filter((child) => !child.ignore && child.show !== false)
                .map((child) => ({ ...child }))
            }
          : {})
      }
      delete copy.trending
      delete copy.new_addition
      if (!old.has(project.name))
        changes.added.push({ ...copy, new_addition: true })
      else {
        const before = old.get(project.name)
        if (before === undefined || project.projectrank === undefined) continue
        const delta = project.projectrank - before
        if (delta && Math.abs(delta) <= 10)
          changes[delta > 0 ? 'up' : 'down'].push({ ...copy, trending: delta })
      }
    }
  }
  collect(currentVisible)
  changes.up.sort((a, b) => b.trending! - a.trending!)
  changes.down.sort((a, b) => a.trending! - b.trending!)
  changes.up = changes.up.slice(0, config.max_trending_projects)
  changes.down = changes.down.slice(0, config.max_trending_projects)
  return changes
}

const booleans = new Set([
  'show',
  'ignore',
  'group',
  'resource',
  'archived',
  'disabled',
  'new_addition'
])
const numeric =
  /(?:_count|_downloads|_pulls|_stars|_installs|_score)$|^(?:projectrank|projectrank_placing|trending)$/
const jsonFields = new Set(['labels', 'metadata', 'license_info'])

export function parseHistory(csv: string): Project[]
export function parseHistory<const D extends ProviderDefinitions>(
  csv: string,
  registry: D
): ProjectFor<D>[]
export function parseHistory(
  csv: string,
  registry: ProviderDefinitions = providerDefinitions
) {
  const fields = projectFields(historyDateSchema, registry, 'history')
  const historyRecordSchema = createHistoryRecordSchema(registry)
  const records = historyCsvSchema.parse(
    parse(csv, {
      columns: true,
      bom: true,
      skip_empty_lines: true
    })
  )
  return records.map((record, index) => {
    const output: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      if (
        !key ||
        /^Unnamed: \d+$/.test(key) ||
        key === 'projects' ||
        value === ''
      )
        continue
      let schema: z.ZodRawShape[string] | undefined = Object.hasOwn(fields, key)
        ? fields[key as keyof typeof fields]
        : undefined
      while (
        schema instanceof z.ZodOptional ||
        schema instanceof z.ZodNullable ||
        schema instanceof z.ZodDefault
      )
        schema = schema.unwrap()
      if (schema instanceof z.ZodString) {
        output[key] = value
      } else if (
        schema instanceof z.ZodBoolean ||
        (!schema && booleans.has(key))
      ) {
        if (!/^(true|false)$/i.test(value))
          throw new Error(`Invalid history boolean ${key} at row ${index + 2}`)
        output[key] = value.toLowerCase() === 'true'
      } else if (
        schema instanceof z.ZodNumber ||
        (!schema && numeric.test(key))
      ) {
        if (value === 'NaN') continue
        const number = Number(value)
        if (!Number.isFinite(number))
          throw new Error(`Invalid history number ${key} at row ${index + 2}`)
        output[key] = number
      } else if (schema && z.safeParse(schema, value).success) {
        output[key] = value
      } else if (schema || jsonFields.has(key)) {
        // Legacy pandas serialized labels as Python repr; only those labels need compatibility.
        if (key === 'labels' && value.startsWith("['")) {
          output[key] = value.slice(2, -2).split("', '")
        } else output[key] = JSON.parse(value)
      } else output[key] = value
    }
    if (typeof output.name !== 'string' || !output.name)
      throw new Error(`History row ${index + 2} requires name`)
    return historyRecordSchema.parse(output)
  })
}

export function writeHistory(projects: Project[]): string {
  const records = projects.map(({ projects: _children, ...project }) =>
    Object.fromEntries(
      Object.entries(project).map(([key, value]) => [
        key,
        typeof value === 'object' && value !== null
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
