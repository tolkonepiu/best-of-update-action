import type { DownloadSource, Project } from '../model.ts'

export function copyProject<P extends Project>(project: P): P {
  return { ...project, metadata: { ...project.metadata } }
}

type KeysOf<V> = {
  [K in keyof Project]-?: NonNullable<Project[K]> extends V ? K : never
}[keyof Project]

export type NumericKey = KeysOf<number>
export type DateKey =
  | 'created_at'
  | 'updated_at'
  | 'last_commit_pushed_at'
  | 'latest_stable_release_published_at'

/** Keeps the larger of the current and the collected value. */
export function maximum(
  project: Project,
  key: NumericKey,
  value: number | undefined
): void {
  if (value !== undefined) project[key] = Math.max(project[key] ?? 0, value)
}

/** Keeps the earliest creation date and the latest of any other date. */
export function mergeDate(
  project: Project,
  key: DateKey,
  value: string | null | undefined
): void {
  if (!value || !Number.isFinite(Date.parse(value))) return
  const old = project[key]
  const newer = !old || Date.parse(value) > Date.parse(old)
  const older = !old || Date.parse(value) < Date.parse(old)
  if (key === 'created_at' ? older : newer) project[key] = value
}

/** Replaces one source's contribution to `monthly_downloads`. */
export function monthly(
  project: Project,
  source: DownloadSource,
  value: number
): void {
  const metadata = (project.metadata ??= {})
  const contributions = { ...metadata.monthly_download_sources }
  project.monthly_downloads = Math.max(
    0,
    (project.monthly_downloads ?? 0) - (contributions[source] ?? 0) + value
  )
  contributions[source] = value
  metadata.monthly_download_sources = contributions
}
