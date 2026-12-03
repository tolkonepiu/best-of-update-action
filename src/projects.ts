import semver from 'semver'
import { defaultConfig } from './config.ts'
import {
  isPermissiveLicense,
  licenseAllowed,
  normalizeLicense
} from './licenses.ts'
import type { Config, DownloadSource, Project } from './model.ts'

export function monthsSince(value: string, now: Date): number {
  const date = new Date(value)
  return (
    (now.getUTCFullYear() - date.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    date.getUTCMonth()
  )
}

function downloadSources(
  project: Project
): Partial<Record<DownloadSource, number>> {
  const sources = { ...project.metadata?.monthly_download_sources }
  for (const source of ['npm', 'pypi', 'cargo'] as const) {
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

export function calculateProjectRank(
  project: Project,
  now = new Date(),
  config: Config = defaultConfig
): number {
  return Math.round(calculateProjectScore(project, now, config))
}

const sums = [
  'commit_count',
  'recent_commit_count',
  'star_count',
  'monthly_downloads',
  'fork_count',
  'watchers_count',
  'release_count',
  'pr_count',
  'open_issue_count',
  'closed_issue_count',
  'dependent_project_count',
  'contributor_count'
] as const
const dates = [
  'created_at',
  'updated_at',
  'last_commit_pushed_at',
  'latest_stable_release_published_at'
] as const

function eligible(project: Project, config: Config, now: Date): boolean {
  if (!project.name || project.ignore || project.show === false) return false
  if (config.hide_archived && project.archived === true) return false
  if ((project.description?.length ?? 0) < config.min_description_length)
    return false
  if (
    project.projectrank !== undefined &&
    project.projectrank < config.min_projectrank
  )
    return false
  if ((project.star_count ?? 0) < config.min_stars) return false
  if (config.require_homepage && !project.homepage) return false
  if (config.require_repo && !(project.github_id || project.github_url))
    return false
  const license = normalizeLicense(project.license, project.license_url)
  if (
    config.require_license &&
    (license.status === 'none' || license.status === 'unknown')
  )
    return false
  if (
    project.license &&
    config.allowed_licenses.length &&
    !licenseAllowed(project.license, config.allowed_licenses)
  )
    return false
  const active = project.last_commit_pushed_at ?? project.updated_at
  return !(
    active &&
    config.project_dead_months > 0 &&
    monthsSince(active, now) > config.project_dead_months
  )
}

function percentile(values: number[], percentage: number): number {
  const index = (values.length - 1) * percentage
  const lower = Math.floor(index)
  return (
    values[lower]! +
    (values[Math.ceil(index)]! - values[lower]!) * (index - lower)
  )
}

export function prepareProjects(
  projects: Project[],
  config: Config,
  now = new Date()
): Project[] {
  const flat = projects.map((project) => ({
    ...project,
    updated_at: project.updated_at ?? project.created_at
  }))
  const groups = new Map(
    flat
      .filter((project) => project.group)
      .map((project) => [project.group_id, project])
  )
  for (const child of flat) {
    if (child.group || !child.group_id) continue
    const group = groups.get(child.group_id)!
    if (
      child.metadata?.github_unavailable ||
      group.metadata?.github_unavailable
    )
      continue
    const sources = downloadSources(child)
    if (Object.keys(sources).length) {
      const combined = downloadSources(group)
      for (const source of Object.keys(sources) as DownloadSource[])
        combined[source] = (combined[source] ?? 0) + sources[source]!
      group.metadata = { ...group.metadata, monthly_download_sources: combined }
    }
    for (const key of sums) {
      if (child[key] !== undefined) group[key] = (group[key] ?? 0) + child[key]
    }
    for (const key of dates) {
      const value = child[key]
      if (
        value &&
        (!group[key] ||
          (key === 'created_at'
            ? Date.parse(value) < Date.parse(group[key])
            : Date.parse(value) > Date.parse(group[key])))
      )
        group[key] = value
    }
  }
  for (const project of flat) {
    if (project.metadata?.github_unavailable) {
      delete project.score
      delete project.projectrank
      delete project.projectrank_placing
      delete project.trending
      delete project.new_addition
      project.show = false
      continue
    }
    const calculated = calculateProjectScore(project, now, config)
    project.score = project.resource
      ? 0
      : Math.max(project.projectrank ?? 0, calculated)
    project.projectrank = project.resource
      ? 0
      : Math.max(project.projectrank ?? -Infinity, Math.round(calculated))
    project.show = eligible(project, config, now)
  }
  const categories = new Map<string, number[]>()
  const all: number[] = []
  for (const project of flat) {
    if (!project.resource && project.score !== undefined) {
      const values = categories.get(project.category!) ?? []
      values.push(project.score)
      all.push(project.score)
      categories.set(project.category!, values)
    }
  }
  for (const values of categories.values()) values.sort((a, b) => a - b)
  all.sort((a, b) => a - b)
  for (const project of flat) {
    delete project.projectrank_placing
    if (project.resource || project.score === undefined) continue
    const category = categories.get(project.category!)!
    const values = category.length >= 10 ? category : all
    project.projectrank_placing =
      project.score >= percentile(values, 0.9)
        ? 1
        : project.score >= percentile(values, 0.6)
          ? 2
          : 3
  }
  const primary = config.sort_by === 'projectrank' ? 'score' : 'star_count'
  const secondary = primary === 'star_count' ? 'score' : 'star_count'
  return flat.sort(
    (a, b) =>
      Number(!!b.resource) - Number(!!a.resource) ||
      (b[primary] ?? 0) - (a[primary] ?? 0) ||
      (b[secondary] ?? 0) - (a[secondary] ?? 0)
  )
}

export function groupProjects(projects: Project[]): Project[] {
  const eligible = projects.filter(
    (project) => !project.ignore && !project.metadata?.github_unavailable
  )
  const groups = new Map(
    eligible
      .filter((project) => project.group)
      .map((project) => [
        project.group_id,
        { ...project, projects: [] as Project[] }
      ])
  )
  const display: Project[] = []
  for (const project of eligible) {
    if (project.group) display.push(groups.get(project.group_id)!)
    else {
      const group = project.group_id ? groups.get(project.group_id) : undefined
      if (group) group.projects.push({ ...project })
      else display.push({ ...project })
    }
  }
  return display
}

export function visibleProjects(projects: Project[]): Project[] {
  return projects
    .filter((project) => project.show !== false)
    .map((project) => ({
      ...project,
      ...(project.projects
        ? {
            projects: project.projects
              .filter((child) => child.show !== false)
              .map((child) => ({ ...child }))
          }
        : {})
    }))
}
