import type { Project } from './model.ts'

export function copyProject<P extends Project>(project: P): P {
  return { ...project, metadata: { ...project.metadata } }
}

type NumericProjectKey = {
  [K in keyof Project]-?: NonNullable<Project[K]> extends number ? K : never
}[keyof Project]

export function maximum(
  project: Project,
  key: NumericProjectKey,
  value: number | undefined
): void {
  if (value !== undefined) project[key] = Math.max(project[key] ?? 0, value)
}

export function date(
  project: Project,
  key: 'created_at' | 'updated_at' | 'last_commit_pushed_at',
  value: string | null | undefined
): void {
  if (!value || !Number.isFinite(Date.parse(value))) return
  const old = project[key]
  if (
    !old ||
    (key === 'created_at'
      ? Date.parse(value) < Date.parse(old)
      : Date.parse(value) > Date.parse(old))
  )
    project[key] = value
}

export function monthly<S extends string>(
  project: {
    monthly_downloads?: number
    metadata?: { monthly_download_sources?: Partial<Record<S, number>> }
  },
  source: NoInfer<S>,
  value: number
): void {
  const metadata = (project.metadata ??= {})
  const contributions: Partial<Record<S, number>> = {
    ...metadata.monthly_download_sources
  }
  project.monthly_downloads = Math.max(
    0,
    (project.monthly_downloads ?? 0) - (contributions[source] ?? 0) + value
  )
  contributions[source] = value
  metadata.monthly_download_sources = contributions
}

export function monthsSince(
  value: string | null | undefined,
  now: Date
): number | undefined {
  if (!value || !Number.isFinite(Date.parse(value))) return undefined
  const then = new Date(value)
  return Math.max(
    1,
    (now.getUTCFullYear() - then.getUTCFullYear()) * 12 +
      now.getUTCMonth() -
      then.getUTCMonth()
  )
}

interface PackageMetadata {
  description?: string | null
  homepage?: string | null
  license?: string | null
  created_at?: string | null
  updated_at?: string | null
}

export function mergeMetadata(project: Project, info: PackageMetadata): void {
  if (
    (!project.description || project.description.length < 10) &&
    info.description
  )
    project.description = info.description
  if (!project.homepage && validUrl(info.homepage))
    project.homepage = info.homepage
  date(project, 'created_at', info.created_at)
  date(project, 'updated_at', info.updated_at)
  if (
    !project.github_id &&
    !project.license &&
    info.license &&
    !/^(NOASSERTION|UNKNOWN)$/i.test(info.license)
  )
    project.license = info.license
}

export function validUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      ['https:', 'http:'].includes(url.protocol) &&
      !!url.hostname &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}
