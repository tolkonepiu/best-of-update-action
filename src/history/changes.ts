import type { Config, Project } from '../model.ts'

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
