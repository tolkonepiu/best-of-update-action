import { parse } from 'csv-parse/sync'
import { stringify } from 'csv-stringify/sync'
import { z } from 'zod'
import type { Project } from '../model.ts'
import { historyRecordSchema } from '../document/project.ts'

const csvRecordsSchema = z.array(z.record(z.string(), z.string()))

export function parseHistory(csv: string): Project[] {
  const records = csvRecordsSchema.parse(
    parse(csv, {
      columns: true,
      bom: true,
      skip_empty_lines: true
    })
  )
  const githubRecords = records.filter(({ github_id }) => github_id)
  return githubRecords.map((record) => {
    const project: Project = historyRecordSchema.parse(
      Object.fromEntries(
        Object.entries(record).filter(([, value]) => value !== '')
      )
    )
    project.name ??= project.github_id
    return Object.fromEntries(
      Object.entries(project).filter(([, value]) => value !== undefined)
    ) as Project
  })
}

// Objects are written with sorted keys so snapshots diff cleanly.
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested !== null && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0
          )
        )
      : nested
  )
}

function csvValue(key: string, value: unknown): unknown {
  if (key === 'score' && typeof value === 'number') return value.toFixed(1)
  if (typeof value === 'object' && value !== null) return sortedJson(value)
  if (typeof value === 'boolean') return String(value)
  return value
}

const leadingColumns = ['name', 'projectrank', 'show']

export function writeHistory(projects: Project[]): string {
  const records = projects.map(({ projects: _children, ...project }) =>
    Object.fromEntries(
      Object.entries(project).map(([key, value]) => [key, csvValue(key, value)])
    )
  )
  const keys = new Set(records.flatMap((record) => Object.keys(record)))
  const columns = [
    ...leadingColumns,
    ...[...keys].filter((key) => !leadingColumns.includes(key)).sort()
  ]
  // Keep exact machine identities; consumers opening CSV in spreadsheets must import text columns as text.
  return stringify(records, { header: true, columns, record_delimiter: '\n' })
}
