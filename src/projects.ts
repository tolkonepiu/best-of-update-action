import semver from 'semver'
import {
  isPermissiveLicense,
  licenseAllowed,
  normalizeLicense
} from './licenses.ts'
import type { Category, Config, Project } from './model.ts'

export function monthsSince(value: string, now: Date): number {
  const date = new Date(value)
  return (
    (now.getUTCFullYear() - date.getUTCFullYear()) * 12 +
    now.getUTCMonth() -
    date.getUTCMonth()
  )
}

export function roundHalfEven(value: number): number {
  const floor = Math.floor(value)
  return value - floor === 0.5
    ? floor + (floor % 2 === 0 ? 0 : 1)
    : Math.round(value)
}

export function calculateProjectRank(
  project: Project,
  now = new Date()
): number {
  if (project.resource) return 0
  let score = 0
  if (project.homepage && project.description) score++
  if (project.github_url) score++
  if (project.license) score += 1 + Number(isPermissiveLicense(project.license))
  if ((project.release_count ?? 0) > 1) score++
  if (
    project.latest_stable_release_number &&
    semver.valid(project.latest_stable_release_number) ===
      project.latest_stable_release_number
  )
    score++
  if (
    project.latest_stable_release_published_at &&
    monthsSince(project.latest_stable_release_published_at, now) < 6
  )
    score++
  if (project.updated_at && monthsSince(project.updated_at, now) < 3) score++
  if (project.created_at && monthsSince(project.created_at, now) >= 6) score++
  const terms: [keyof Project, number, number, boolean][] = [
    ['dependent_project_count', 1.5, 0, false],
    ['star_count', 2, -1, true],
    ['fork_count', 2, 0, false],
    ['contributor_count', 2, -1, false],
    ['commit_count', 2, -1, false],
    ['watchers_count', 2, -1, true],
    ['greasy_fork_fan_score', 2, -1, true],
    ['closed_issue_count', 2, -1, true],
    ['monthly_downloads', 2, -1, true],
    ['recent_commit_count', 1.5, -1, true]
  ]
  for (const [key, divisor, offset, penalizeZero] of terms) {
    const value = project[key]
    if (typeof value === 'number' && value > 0)
      score += roundHalfEven(Math.log(value) / divisor) + offset
    else if (value === 0 && penalizeZero) score--
  }
  return Math.max(0, score)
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
  const flat: Project[] = []
  function collect(items: Project[], parent?: string): void {
    for (const item of items) {
      const { projects: children, ...fields } = item
      const project = { ...fields }
      if (parent && !project.group_id) project.group_id = parent
      if (project.group_id) project.group_id = project.group_id.toLowerCase()
      project.category ??= 'others'
      project.updated_at ??= project.created_at
      flat.push(project)
      collect(children ?? [], project.group ? project.group_id : parent)
    }
  }
  collect(projects)
  const names = new Set<string>()
  const groups = new Map<string, Project>()
  for (const project of flat) {
    const name = project.name
    if (names.has(name))
      throw new Error(`Duplicate project name: ${project.name}`)
    names.add(name)
    if (project.group) {
      if (!project.group_id)
        throw new Error(`Group ${project.name} requires group_id`)
      if (groups.has(project.group_id))
        throw new Error(`Duplicate group ID: ${project.group_id}`)
      groups.set(project.group_id, project)
    }
  }
  for (const child of flat) {
    if (child.group || !child.group_id) continue
    const group = groups.get(child.group_id)
    if (!group) throw new Error(`Missing group: ${child.group_id}`)
    if (
      child.metadata?.github_unavailable ||
      group.metadata?.github_unavailable
    )
      continue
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
      delete project.projectrank
      delete project.projectrank_placing
      delete project.trending
      delete project.new_addition
      project.show = false
      continue
    }
    project.projectrank = project.resource
      ? 0
      : Math.max(
          project.projectrank ?? -Infinity,
          calculateProjectRank(project, now)
        )
    project.show = eligible(project, config, now)
  }
  const categories = new Map<string, number[]>()
  for (const project of flat) {
    if (!project.resource && project.projectrank) {
      const values = categories.get(project.category!) ?? []
      values.push(project.projectrank)
      categories.set(project.category!, values)
    }
  }
  for (const values of categories.values()) values.sort((a, b) => a - b)
  for (const project of flat) {
    delete project.projectrank_placing
    if (project.resource || !project.projectrank) continue
    const values = categories.get(project.category!)!
    project.projectrank_placing =
      project.projectrank >= percentile(values, 0.9)
        ? 1
        : project.projectrank >= percentile(values, 0.6)
          ? 2
          : 3
  }
  const primary = config.sort_by
  const secondary = primary === 'star_count' ? 'projectrank' : 'star_count'
  return flat.sort(
    (a, b) =>
      Number(!!b.resource) - Number(!!a.resource) ||
      (b[primary] ?? 0) - (a[primary] ?? 0) ||
      (b[secondary] ?? 0) - (a[secondary] ?? 0)
  )
}

export function visibleProjects(
  projects: Project[],
  categories: Category[]
): Project[] {
  const ignored = new Set(
    categories
      .filter((category) => category.ignore)
      .map((category) => category.category)
  )
  const allowed = (project: Project): boolean =>
    !project.ignore &&
    project.show !== false &&
    !ignored.has(project.category ?? 'others')
  const groups = new Set(
    projects
      .filter(
        (project) => project.group && !project.metadata?.github_unavailable
      )
      .map((project) => project.group_id?.toLowerCase())
  )
  return projects
    .filter(
      (project) =>
        allowed(project) &&
        (project.group ||
          !project.group_id ||
          !groups.has(project.group_id.toLowerCase()))
    )
    .map((project) => {
      if (!project.group) return { ...project }
      return {
        ...project,
        projects: projects
          .filter(
            (child) =>
              !child.group &&
              child.group_id?.toLowerCase() ===
                project.group_id?.toLowerCase() &&
              allowed(child)
          )
          .map((child) => ({ ...child }))
      }
    })
}
