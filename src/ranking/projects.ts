import { licenseAllowed, normalizeLicense } from './licenses.ts'
import { mergeDate, type DateKey, type NumericKey } from '../shared/merge.ts'
import type { Config, DownloadSource, Project } from '../model.ts'
import {
  calculateProjectScore,
  downloadSources,
  monthsInactive
} from './projectrank.ts'

const sums: readonly NumericKey[] = [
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
]
const dates: readonly DateKey[] = [
  'created_at',
  'updated_at',
  'last_commit_pushed_at',
  'latest_stable_release_published_at'
]

function eligible(project: Project, config: Config, now: Date): boolean {
  if (project.show === false) return false
  if (config.hide_archived && project.archived === true) return false
  if ((project.description?.length ?? 0) < config.min_description_length)
    return false
  if (
    project.projectrank !== undefined &&
    project.projectrank < config.min_projectrank
  )
    return false
  if ((project.star_count ?? 0) < config.min_stars) return false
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
  const inactive = monthsInactive(project, now)
  return !(
    inactive !== undefined &&
    config.project_dead_months > 0 &&
    inactive > config.project_dead_months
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
      const value = child[key]
      if (value !== undefined) group[key] = (group[key] ?? 0) + value
    }
    for (const key of dates) mergeDate(group, key, child[key])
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
    (project) => !project.metadata?.github_unavailable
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
