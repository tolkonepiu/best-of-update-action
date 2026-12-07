import semver from 'semver'
import { defaultConfig } from '../document/configuration.ts'
import { isPermissiveLicense, normalizeLicense } from './licenses.ts'
import { monthsSince } from '../shared/dates.ts'
import type { Config, DownloadSource, Project } from '../model.ts'

/** Months since the last commit (or update), if known. */
export function monthsInactive(
  project: Project,
  now: Date
): number | undefined {
  const active = project.last_commit_pushed_at ?? project.updated_at
  return active ? monthsSince(active, now) : undefined
}

export function downloadSources(
  project: Project
): Partial<Record<DownloadSource, number>> {
  const sources = { ...project.metadata?.monthly_download_sources }
  for (const source of ['npm', 'pypi'] as const) {
    const value = project[`${source}_monthly_downloads`]
    if (value !== undefined) sources[source] ??= value
  }
  return sources
}

export function calculateProjectScore(
  project: Project,
  now = new Date(),
  config: Config = defaultConfig
): number {
  if (project.resource) return 0
  const log = (value = 0) => Math.log1p(value)
  const sources = downloadSources(project)
  const registry = Object.entries(sources).filter(
    ([source]) => source !== 'github'
  )
  const tracked = Object.values(sources).reduce((sum, value) => sum + value, 0)
  const untracked = Math.max(0, (project.monthly_downloads ?? 0) - tracked)
  const registryKnown =
    registry.length > 0 ||
    untracked > 0 ||
    (project.monthly_downloads !== undefined && sources.github === undefined)
  const downloads = registry.reduce((sum, [, value]) => sum + value, untracked)
  const popularity =
    log(project.star_count) +
    0.25 * log(project.fork_count) +
    0.25 * log(project.watchers_count)
  const adoption =
    registryKnown || (project.dependent_project_count ?? 0) > 0
      ? log(downloads + (project.dependent_project_count ?? 0))
      : 0.5 * log(sources.github)
  const maintenance = Math.min(
    config.projectrank_maintenance_cap,
    project.monorepo ? 1.5 : Infinity,
    0.5 * log(project.recent_commit_count) +
      0.25 * log(project.closed_issue_count)
  )
  const community = project.monorepo
    ? 0
    : project.metadata?.github_contributors_overflow
      ? config.projectrank_community_cap
      : Math.min(
          config.projectrank_community_cap,
          0.5 * log(project.contributor_count)
        )
  const recent = (value: string | undefined, months: number) =>
    !!value &&
    Date.parse(value) <= now.getTime() &&
    monthsSince(value, now) < months
  let bonuses = 0
  if (project.homepage && project.homepage !== project.github_url) bonuses++
  if (normalizeLicense(project.license).status === 'spdx')
    bonuses += 1 + Number(isPermissiveLicense(project.license))
  if ((project.release_count ?? 0) > 1) bonuses++
  if (
    project.latest_stable_release_number &&
    /\d+\.\d+\.\d+/.test(project.latest_stable_release_number) &&
    semver.coerce(project.latest_stable_release_number)
  )
    bonuses++
  if (recent(project.latest_stable_release_published_at, 6)) bonuses++
  if (recent(project.last_commit_pushed_at, 3)) bonuses++
  if (project.created_at && monthsSince(project.created_at, now) >= 6) bonuses++
  return (
    0.645 *
    (config.projectrank_popularity_weight * popularity +
      config.projectrank_adoption_weight * adoption +
      config.projectrank_maintenance_weight * maintenance +
      config.projectrank_community_weight * community +
      config.projectrank_quality_weight * bonuses)
  )
}
