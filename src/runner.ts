import path from 'node:path'
import PQueue from 'p-queue'
import { parseDocument } from './document/parse.ts'
import { getChanges } from './history/changes.ts'
import { parseHistory, writeHistory } from './history/snapshot.ts'
import type { Config, Project } from './model.ts'
import {
  groupProjects,
  prepareProjects,
  visibleProjects
} from './ranking/projects.ts'
import {
  createProviderContext,
  providers as defaultProviders,
  type MetadataCollector,
  type ProviderContext
} from './providers/index.ts'
import { renderChanges, renderList } from './render/markdown.ts'
import { Workspace } from './workspace.ts'

export interface RunOptions {
  workspace: string
  projectsFile?: string
  token?: string
  now?: Date
  warn?: (message: string) => void
  providers?: readonly MetadataCollector[]
}

export interface RunResult {
  output_file: string
  history_file: string
  updates_file: string
  project_count: number
}

interface Paths {
  projects: string
  output: string
  updates: string
  history?: { folder: string; snapshot: string; changes: string }
  header?: string
  footer?: string
}

async function resolvePaths(
  workspace: Workspace,
  projectsFile: string,
  config: Config,
  date: string
): Promise<Paths> {
  const optional = (file: string | undefined) =>
    file ? workspace.resolve(file) : Promise.resolve(undefined)
  const historyFolder = config.projects_history_folder
  const paths: Paths = {
    projects: projectsFile,
    output: await workspace.resolve(config.output_file),
    updates: await workspace.resolve(
      path.join(path.dirname(config.output_file), 'latest-changes.md')
    ),
    history:
      historyFolder === null
        ? undefined
        : {
            folder: await workspace.resolve(historyFolder),
            snapshot: await workspace.resolve(
              path.join(historyFolder, `${date}_projects.csv`)
            ),
            changes: await workspace.resolve(
              path.join(historyFolder, `${date}_changes.md`)
            )
          },
    header: await optional(config.markdown_header_file),
    footer: await optional(config.markdown_footer_file)
  }
  await Workspace.assertDistinct(
    [paths.projects, paths.header, paths.footer].filter(
      (file): file is string => !!file
    ),
    [
      paths.output,
      paths.updates,
      paths.history?.snapshot,
      paths.history?.changes
    ].filter((file): file is string => !!file)
  )
  return paths
}

/** The latest snapshot dated no later than `date`. */
async function previousSnapshot(
  workspace: Workspace,
  folder: string,
  date: string
): Promise<Project[]> {
  const latest = (await workspace.list(folder))
    .filter(
      (name) =>
        /^\d{4}-\d{2}-\d{2}_projects\.csv$/.test(name) &&
        name.slice(0, 10) <= date
    )
    .sort()
    .at(-1)
  if (!latest) return []
  const file = await workspace.resolve(
    workspace.relative(path.join(folder, latest))
  )
  return parseHistory(await workspace.read(file))
}

/** Runs every applicable provider over every project; the first failure aborts the rest. */
async function collectMetadata(
  projects: readonly Project[],
  collectors: readonly MetadataCollector[],
  context: ProviderContext,
  abort: AbortController
): Promise<Project[]> {
  const queue = new PQueue({ concurrency: 4 })
  return Promise.all(
    projects.map((input) =>
      queue.add(
        async () => {
          let project = input
          for (const collector of collectors) {
            abort.signal.throwIfAborted()
            if (!collector.view(project).id) continue
            try {
              project = await collector.enrich(project, context)
            } catch (error) {
              const reason =
                error instanceof Error
                  ? error.message
                  : 'Unknown metadata error'
              const failure = new Error(
                `Metadata collection failed for "${project.github_id}" via ${collector.id}: ${reason}`,
                { cause: error }
              )
              // Abort before this task releases its slot, so queued projects cannot start.
              abort.abort(failure)
              throw failure
            }
          }
          return project
        },
        { signal: abort.signal }
      )
    )
  )
}

export async function run(options: RunOptions): Promise<RunResult> {
  const workspace = await Workspace.open(options.workspace)
  const now = options.now ?? new Date()
  if (!Number.isFinite(now.getTime()))
    throw new Error('Invalid generation date')
  const date = now.toISOString().slice(0, 10)
  const projectsFile = await workspace.resolve(
    options.projectsFile ?? 'projects.yaml'
  )
  const document = parseDocument(await workspace.read(projectsFile))
  const config = document.configuration
  const paths = await resolvePaths(workspace, projectsFile, config, date)

  const [previous, header, footer] = await Promise.all([
    paths.history
      ? previousSnapshot(workspace, paths.history.folder, date)
      : [],
    paths.header ? workspace.read(paths.header) : '',
    paths.footer ? workspace.read(paths.footer) : ''
  ])
  const abort = new AbortController()
  const context = createProviderContext(
    options.token ?? '',
    { warn: options.warn },
    now,
    abort.signal,
    previous
  )
  const enriched = await collectMetadata(
    document.projects,
    options.providers ?? defaultProviders,
    context,
    abort
  )

  // All acquisition and rendering must succeed before touching published files.
  const prepared = prepareProjects(enriched, config, now)
  const display = groupProjects(prepared)
  const visible = visibleProjects(display)
  const detected = getChanges(visible, previous, config)
  const byId = new Map(
    [...detected.added, ...detected.up, ...detected.down].map((project) => [
      project.github_id,
      project
    ])
  )
  for (const heading of display) {
    for (const project of [heading, ...(heading.projects ?? [])]) {
      const markers = byId.get(project.github_id)
      if (markers?.new_addition !== undefined)
        project.new_addition = markers.new_addition
      if (markers?.trending !== undefined) project.trending = markers.trending
    }
  }
  const changes = renderChanges(detected, document, now)
  const files = new Map<string, string>([
    [paths.output, renderList(document, display, { header, footer, now })],
    [paths.updates, changes]
  ])
  if (paths.history) {
    files.set(paths.history.snapshot, writeHistory(prepared))
    files.set(paths.history.changes, changes)
  }
  await workspace.writeAll(files)

  return {
    output_file: workspace.relative(paths.output),
    history_file: paths.history
      ? workspace.relative(paths.history.snapshot)
      : '',
    updates_file: workspace.relative(paths.updates),
    project_count: visible.reduce(
      (count, project) => count + 1 + (project.projects?.length ?? 0),
      0
    )
  }
}
