import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises'
import path from 'node:path'
import { parseDocument } from './config.ts'
import { getChanges, parseHistory, writeHistory } from './history.ts'
import type { Project } from './model.ts'
import { prepareProjects, visibleProjects } from './projects.ts'
import {
  createMetadataProviders,
  providerDefinitions,
  type MetadataProvider
} from './providers/index.ts'
import type { ProviderDefinitions } from './providers/types.ts'
import { renderChanges, renderList } from './render.ts'

export interface RunOptions {
  workspace: string
  projectsFile?: string
  token?: string
  now?: Date
  warn?: (message: string) => void
  providers?: readonly MetadataProvider[]
  registry?: ProviderDefinitions
}

export interface RunResult {
  output_file: string
  history_file: string
  updates_file: string
  project_count: number
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

// Check existing ancestors as well: lexical containment alone misses symlinks.
async function workspacePath(root: string, value: string): Promise<string> {
  if (!value || path.isAbsolute(value)) {
    throw new Error(`Expected a relative repository path: ${value}`)
  }
  const resolved = path.resolve(root, value)
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path leaves the repository: ${value}`)
  }
  let ancestor = resolved
  for (;;) {
    try {
      const actual = await realpath(ancestor)
      if (actual !== root && !actual.startsWith(`${root}${path.sep}`)) {
        throw new Error(`Symlink leaves the repository: ${value}`)
      }
      return resolved
    } catch (error) {
      if (!missing(error)) throw error
      ancestor = path.dirname(ancestor)
    }
  }
}

async function latestHistory(
  folder: string,
  date: string,
  registry: ProviderDefinitions
): Promise<Project[]> {
  let names: string[]
  try {
    names = await readdir(folder)
  } catch (error) {
    if (missing(error)) return []
    throw error
  }
  const latest = names
    .filter(
      (name) =>
        /^\d{4}-\d{2}-\d{2}_projects\.csv$/.test(name) &&
        name.slice(0, 10) <= date
    )
    .sort()
    .at(-1)
  if (!latest) return []
  const file = await workspacePath(folder, latest)
  return parseHistory(await readFile(file, 'utf8'), registry)
}

export async function run(options: RunOptions): Promise<RunResult> {
  const root = await realpath(options.workspace)
  const registry = options.registry ?? providerDefinitions
  const now = options.now ?? new Date()
  if (!Number.isFinite(now.getTime()))
    throw new Error('Invalid generation date')
  const date = now.toISOString().slice(0, 10)
  const projectsFile = await workspacePath(
    root,
    options.projectsFile ?? 'projects.yaml'
  )
  const document = parseDocument(await readFile(projectsFile, 'utf8'), registry)
  const config = document.configuration
  const output = await workspacePath(root, config.output_file)
  const updates = await workspacePath(
    root,
    path.join(path.dirname(config.output_file), 'latest-changes.md')
  )
  const historyFolder =
    config.projects_history_folder === null
      ? undefined
      : await workspacePath(root, config.projects_history_folder)
  const historyFile = historyFolder
    ? await workspacePath(
        root,
        path.join(config.projects_history_folder!, `${date}_projects.csv`)
      )
    : undefined
  const changesFile = historyFolder
    ? await workspacePath(
        root,
        path.join(config.projects_history_folder!, `${date}_changes.md`)
      )
    : undefined
  const headerFile = config.markdown_header_file
    ? await workspacePath(root, config.markdown_header_file)
    : undefined
  const footerFile = config.markdown_footer_file
    ? await workspacePath(root, config.markdown_footer_file)
    : undefined
  const inputs = new Set(
    await Promise.all(
      [projectsFile, headerFile, footerFile]
        .filter((file): file is string => Boolean(file))
        .map((file) => realpath(file))
    )
  )
  const destinations = [output, updates, historyFile, changesFile].filter(
    (file): file is string => Boolean(file)
  )
  const actualDestinations = await Promise.all(
    destinations.map(async (file) => {
      try {
        return await realpath(file)
      } catch (error) {
        if (missing(error)) return file
        throw error
      }
    })
  )
  if (
    new Set(destinations).size !== destinations.length ||
    new Set(actualDestinations).size !== actualDestinations.length ||
    actualDestinations.some((file) => inputs.has(file))
  ) {
    throw new Error(
      'Generated paths must be distinct and must not overwrite input files'
    )
  }

  const [previous, header, footer] = await Promise.all([
    historyFolder
      ? latestHistory(historyFolder, date, registry)
      : Promise.resolve([]),
    headerFile ? readFile(headerFile, 'utf8') : Promise.resolve(''),
    footerFile ? readFile(footerFile, 'utf8') : Promise.resolve('')
  ])
  const providers =
    options.providers ??
    createMetadataProviders(
      options.token ?? '',
      { warn: options.warn },
      registry
    )
  const ignoredCategories = new Set(
    document.categories
      .filter((category) => category.ignore)
      .map((category) => category.category)
  )
  const flat: Project[] = []
  function collect(items: Project[], parentGroup?: string): void {
    for (const { projects: children, ...project } of items) {
      project.group_id ??= parentGroup
      flat.push(project)
      collect(children ?? [], project.group ? project.group_id : parentGroup)
    }
  }
  collect(document.projects)
  const ignoredGroups = new Set(
    flat
      .filter(
        (project) =>
          project.group &&
          (project.ignore ||
            ignoredCategories.has(project.category ?? 'others'))
      )
      .map((project) => project.group_id?.toLowerCase())
  )
  const projects = flat.filter(
    (project) =>
      !project.ignore &&
      !ignoredCategories.has(project.category ?? 'others') &&
      !ignoredGroups.has(project.group_id?.toLowerCase())
  )
  const enriched = new Array<Project>(projects.length)
  const previousByName = new Map(
    previous.map((project) => [project.name, project])
  )
  let next = 0
  let failed = false
  await Promise.all(
    Array.from({ length: Math.min(4, projects.length) }, async () => {
      for (;;) {
        const index = next++
        if (failed || index >= projects.length) return
        let project = projects[index]
        for (const provider of providers) {
          if (failed) return
          if (provider.supports(project)) {
            try {
              project = await provider.enrich(project, now)
            } catch (error) {
              failed = true
              const reason =
                error instanceof Error
                  ? error.message
                  : 'Unknown metadata error'
              throw new Error(
                `Metadata collection failed for "${project.name}" via ${provider.id}: ${reason}`,
                { cause: error }
              )
            }
          }
        }
        const before = previousByName.get(project.name)
        if (
          project.metadata?.github_unavailable !== 'not_found' &&
          project.metadata?.github_unavailable !== 'blocked' &&
          project.metadata?.github_release_downloads_incomplete &&
          projects[index].monthly_downloads === undefined &&
          before?.monthly_downloads !== undefined
        ) {
          // Partial asset data is not evidence that previously measured downloads fell.
          project.monthly_downloads = before.monthly_downloads
          if (before.github_release_downloads !== undefined) {
            project.github_release_downloads = before.github_release_downloads
          }
          project.metadata = {
            ...project.metadata,
            stale_fields: ['monthly_downloads', 'github_release_downloads'],
            stale_reason:
              'Incomplete GitHub release assets; retained previous CSV aggregate'
          }
          options.warn?.(
            `Incomplete GitHub assets for ${project.name}; retaining previous CSV download aggregate`
          )
        }
        enriched[index] = project
      }
    })
  )

  // All acquisition and rendering must succeed before touching published files.
  const prepared = prepareProjects(enriched, config, now)
  const visible = visibleProjects(prepared, document.categories)
  const changes = getChanges(visible, previous, config)
  const changesMarkdown = renderChanges(changes, document, now, registry)
  const files = new Map<string, string>([
    [output, renderList(document, prepared, { header, footer, now, registry })],
    [updates, changesMarkdown]
  ])
  if (historyFile && changesFile) {
    files.set(historyFile, writeHistory(prepared))
    files.set(changesFile, changesMarkdown)
  }
  const staged: Array<{ temporary: string; destination: string }> = []
  try {
    for (const [destination, contents] of files) {
      await mkdir(path.dirname(destination), { recursive: true })
      const temporary = `${destination}.${randomUUID()}.tmp`
      staged.push({ temporary, destination })
      await writeFile(temporary, contents, { flag: 'wx' })
    }
    for (const { temporary, destination } of staged) {
      await rename(temporary, destination)
    }
  } finally {
    await Promise.all(
      staged.map(({ temporary }) => rm(temporary, { force: true }))
    )
  }
  return {
    output_file: path.relative(root, output),
    history_file: historyFile ? path.relative(root, historyFile) : '',
    updates_file: path.relative(root, updates),
    project_count: visible.reduce(
      (count, project) => count + 1 + (project.projects?.length ?? 0),
      0
    )
  }
}
