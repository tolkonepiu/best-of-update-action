import { Octokit } from '@octokit/rest'
import { retry } from '@octokit/plugin-retry'
import { throttling } from '@octokit/plugin-throttling'
import type { z } from 'zod'
import { monthsForRate } from '../../shared/dates.ts'
import { schemaDiagnostics } from '../../shared/diagnostics.ts'
import { validUrl } from '../../shared/escape.ts'
import { HttpClient, type Dependencies } from '../../shared/http.ts'
import { copyProject, maximum, mergeDate, monthly } from '../../shared/merge.ts'
import type { Project, ProjectMetadata } from '../../model.ts'
import { githubIdSchema } from '../../document/scalars.ts'
import { GitHubPacing, type GitHubClock } from './pacing.ts'
import {
  commitsSchema,
  contributorsOverflowSchema,
  contributorsSchema,
  coreGraphqlSchema,
  coreQuery,
  licenseSchema,
  repositoryBlockedSchema,
  repositoryNotFoundSchema,
  requestErrorSchema,
  restReleasesSchema,
  type CoreRepository,
  type Release
} from './schemas.ts'
import { discoverNpm } from '../npm.ts'
import { discoverPypi } from '../pypi.ts'

// Rate-limit waits beyond this are not worth holding a scheduled job for.
const MAX_RATE_LIMIT_RETRIES = 2
const MAX_RATE_LIMIT_WAIT_SECONDS = 300

type BlockReason = NonNullable<ProjectMetadata['github_block_reason']>
type ContributorsOverflow = NonNullable<
  ProjectMetadata['github_contributors_overflow']
>

class RepositoryNotFoundError extends Error {}

class RepositoryBlockedError extends Error {
  readonly reason: BlockReason
  constructor(reason: BlockReason) {
    super(`Repository blocked: ${reason}`)
    this.reason = reason
  }
}

class GitHubRequestError extends Error {
  readonly status: number | undefined
  constructor(
    status: number | undefined,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.status = status
  }
}

interface Repo {
  owner: string
  repo: string
}

interface ApiResponse<T> {
  data: T
  link?: string
}

/** Everything collected about one repository. */
interface Repository {
  core: CoreRepository
  commits?: { total: number; recent: number }
  releaseCount: number
  releases: Release[]
  licenseUrl?: string
  contributors: { count?: number; overflow?: ContributorsOverflow }
}

type ReleaseDownloads =
  | { status: 'complete'; total: number; monthly?: number }
  | { status: 'incomplete' }

function repoOf(id: string): Repo {
  const parsed = githubIdSchema.safeParse(id)
  if (!parsed.success || parsed.data !== id)
    throw new Error('Invalid GitHub repository ID')
  const [owner, repo] = id.split('/')
  return { owner, repo }
}

function linkPage(link: string | undefined, relation: 'next' | 'last') {
  const match = link?.match(new RegExp(`<([^>]+)>;\\s*rel="${relation}"`))
  if (!match) return undefined
  const page = Number(new URL(match[1]).searchParams.get('page'))
  if (!Number.isSafeInteger(page) || page < 1)
    throw new Error('Invalid GitHub pagination')
  return page
}

// A per_page=1 listing exposes its total as the number of the last page.
function listCount(response: ApiResponse<unknown[]>): number {
  const last = linkPage(response.link, 'last')
  if (last !== undefined) return last
  if (linkPage(response.link, 'next') !== undefined)
    throw new Error('Incomplete GitHub count pagination')
  return response.data.length
}

function throwIfNotFound(data: unknown): void {
  if (repositoryNotFoundSchema.safeParse(data).success)
    throw new RepositoryNotFoundError()
}

const Client = Octokit.plugin(retry, throttling)

/** Collects repository metadata through the GitHub API, one request at a time. */
export class GitHubClient {
  private readonly client: InstanceType<typeof Client>
  private readonly cache = new Map<string, Promise<Repository>>()
  private readonly token: string
  private readonly dependencies: Dependencies
  private readonly pacing: GitHubPacing
  private readonly http: HttpClient
  private readonly contributorOverflows = new Map<
    string,
    ContributorsOverflow
  >()

  constructor(
    token: string,
    dependencies: Dependencies = {},
    clock?: GitHubClock,
    http = new HttpClient(dependencies),
    previous: readonly Project[] = []
  ) {
    this.token = token
    this.http = http
    for (const project of previous) {
      const observation = project.metadata?.github_contributors_overflow
      if (observation)
        this.contributorOverflows.set(observation.repository_id, observation)
    }
    this.dependencies = dependencies
    this.pacing = new GitHubPacing(dependencies, clock)
    const onLimit =
      (kind: string) =>
      (
        after: number,
        options: { method: string; url: string },
        _client: unknown,
        count: number
      ) => {
        if (
          count >= MAX_RATE_LIMIT_RETRIES ||
          after > MAX_RATE_LIMIT_WAIT_SECONDS
        )
          return false
        dependencies.warn?.(
          `GitHub ${kind} rate limit on ${options.method} ${options.url}; retrying in ${after}s`
        )
        return true
      }
    this.client = new Client({
      auth: token || undefined,
      request: { fetch: this.pacing.fetch },
      // 429 is handled by throttling, which honors GitHub's reset headers.
      retry: {
        retries: dependencies.retries ?? 3,
        doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451]
      },
      throttle: {
        // Throttling limiters are process-wide and keyed by this ID.
        id: crypto.randomUUID(),
        onRateLimit: onLimit('primary'),
        onSecondaryRateLimit: onLimit('secondary')
      },
      log: { debug() {}, info() {}, warn() {}, error() {} }
    })
  }

  async enrich(project: Project, now: Date): Promise<Project> {
    if (!this.token) throw new Error('GitHub metadata requires a token')
    const key = project.github_id.toLowerCase()
    let pending = this.cache.get(key)
    if (!pending) {
      pending = this.collect(project.github_id, now)
      this.cache.set(key, pending)
    }
    let repository: Repository
    try {
      repository = await pending
    } catch (error) {
      if (error instanceof RepositoryNotFoundError)
        return this.unavailable(project)
      if (error instanceof RepositoryBlockedError)
        return this.unavailable(project, error.reason)
      throw error
    }
    const p = this.merge(project, repository, now)
    const npmId =
      p.npm_id ?? (await discoverNpm(repository.core.packageJson, this.http))
    if (npmId) p.npm_id = npmId
    const pypiId =
      p.pypi_id ??
      (await discoverPypi(repository.core.pyprojectToml, this.http))
    if (pypiId) p.pypi_id = pypiId
    return p
  }

  private unavailable(project: Project, blockReason?: BlockReason): Project {
    const p = copyProject(project)
    const metadata = p.metadata!
    delete metadata.github_block_reason
    delete metadata.github_contributors_overflow
    metadata.github_unavailable = blockReason ? 'blocked' : 'not_found'
    if (blockReason) metadata.github_block_reason = blockReason
    this.dependencies.warn?.(
      `GitHub repository unavailable to current credentials: ${project.github_id} (${blockReason ? `blocked: ${blockReason}` : 'not_found'})`
    )
    return p
  }

  private async request<T>(
    id: string,
    route: string,
    parameters: Record<string, unknown>,
    schema: z.ZodType<T>,
    context: string
  ): Promise<ApiResponse<T>> {
    const signal = this.dependencies.signal
    const graphql = route === 'POST /graphql'
    signal?.throwIfAborted()
    let response
    try {
      response = await this.pacing.request(
        () =>
          this.client.request(route, { ...parameters, request: { signal } }),
        signal
      )
    } catch (error) {
      signal?.throwIfAborted()
      const failure = requestErrorSchema.safeParse(error).data
      if (graphql && failure?.response?.status === 200)
        throwIfNotFound(failure.response.data)
      const blocked = repositoryBlockedSchema.safeParse(error)
      if (blocked.success)
        throw new RepositoryBlockedError(
          blocked.data.response.data.block.reason
        )
      const status = failure?.status
      const requestId = failure?.response?.headers?.['x-github-request-id']
      throw new GitHubRequestError(
        status,
        `GitHub ${context} request failed for ${id}${status ? ` (HTTP ${status})` : ''}${typeof requestId === 'string' ? `; requestId=${requestId}` : ''}`,
        { cause: error }
      )
    }
    if (graphql) throwIfNotFound(response.data)
    const parsed = schema.safeParse(
      response.status === 204 ? [] : response.data
    )
    if (!parsed.success)
      throw new Error(
        `Invalid GitHub ${context} response for ${id} (HTTP ${response.status}); ${schemaDiagnostics(parsed.error)}`
      )
    const link = response.headers.link
    return {
      data: parsed.data,
      link: typeof link === 'string' ? link : undefined
    }
  }

  private async collect(id: string, now: Date): Promise<Repository> {
    const { data } = await this.request(
      id,
      'POST /graphql',
      { query: coreQuery, variables: repoOf(id) },
      coreGraphqlSchema,
      'core metadata'
    )
    const core = data.data.repository
    // Follow-up requests use the canonical name after a rename.
    const repo = repoOf(core.nameWithOwner ?? id)
    const releases =
      core.releases.totalCount === 0 ? [] : await this.collectReleases(id, repo)
    return {
      core,
      commits: core.defaultBranchRef?.target
        ? await this.collectCommits(id, repo, now)
        : undefined,
      releaseCount: Math.max(core.releases.totalCount, releases.length),
      releases,
      licenseUrl: await this.collectLicenseUrl(id, repo),
      contributors: await this.collectContributors(id, repo, core.id, now)
    }
  }

  private async collectCommits(id: string, repo: Repo, now: Date) {
    const route = 'GET /repos/{owner}/{repo}/commits'
    const since = new Date(now.getTime() - 90 * 86_400_000).toISOString()
    const all = await this.request(
      id,
      route,
      { ...repo, per_page: 1 },
      commitsSchema,
      'commits'
    )
    const recent = await this.request(
      id,
      route,
      { ...repo, per_page: 1, since },
      commitsSchema,
      'commits'
    )
    return { total: listCount(all), recent: listCount(recent) }
  }

  // Release listings embed their assets, so each page costs one request.
  private async collectReleases(id: string, repo: Repo): Promise<Release[]> {
    const releases: Release[] = []
    for (let page: number | undefined = 1; page !== undefined;) {
      const response = await this.request(
        id,
        'GET /repos/{owner}/{repo}/releases',
        { ...repo, per_page: 100, page },
        restReleasesSchema,
        'releases'
      )
      releases.push(...response.data)
      const next = linkPage(response.link, 'next')
      if (next !== undefined && next <= page)
        throw new Error(`Invalid GitHub pagination for ${id}`)
      page = next
    }
    return releases
  }

  private async collectLicenseUrl(id: string, repo: Repo) {
    try {
      const { data } = await this.request(
        id,
        'GET /repos/{owner}/{repo}/license',
        { ...repo },
        licenseSchema,
        'license'
      )
      return validUrl(data.html_url) ? data.html_url : undefined
    } catch (error) {
      if (error instanceof GitHubRequestError && error.status === 404)
        return undefined
      throw error
    }
  }

  private async collectContributors(
    id: string,
    repo: Repo,
    repositoryId: string,
    now: Date
  ) {
    const observation = this.contributorOverflows.get(repositoryId)
    if (observation) {
      const age = now.getTime() - Date.parse(observation.checked_at)
      if (age >= 0 && age < 30 * 86_400_000) return { overflow: observation }
    }
    try {
      return {
        count: listCount(
          await this.request(
            id,
            'GET /repos/{owner}/{repo}/contributors',
            { ...repo, per_page: 1, anon: 'true' },
            contributorsSchema,
            'contributor'
          )
        )
      }
    } catch (error) {
      if (
        error instanceof GitHubRequestError &&
        contributorsOverflowSchema.safeParse(error.cause).success
      ) {
        this.dependencies.warn?.(
          `GitHub contributor list too large for ${id}; recording the GitHub limit`
        )
        return {
          overflow: {
            repository_id: repositoryId,
            checked_at: now.toISOString()
          }
        }
      }
      throw error
    }
  }

  private merge(project: Project, repository: Repository, now: Date): Project {
    const { core: r } = repository
    const p = copyProject(project)
    const metadata = p.metadata!
    delete metadata.github_unavailable
    delete metadata.github_block_reason
    delete metadata.github_contributors_overflow
    if (repository.contributors.overflow)
      metadata.github_contributors_overflow = repository.contributors.overflow
    p.github_url = `https://github.com/${project.github_id}`
    const description = p.description?.trim() || r.description?.trim()
    if (description) p.description = description
    p.homepage = validUrl(r.homepageUrl) ? r.homepageUrl : undefined
    p.license = r.licenseInfo?.spdxId?.trim() || undefined
    p.license_url = repository.licenseUrl
    if (
      r.nameWithOwner &&
      r.nameWithOwner.toLowerCase() !== project.github_id.toLowerCase()
    )
      p.updated_github_id = r.nameWithOwner
    if (r.isArchived !== undefined) p.archived = r.isArchived
    mergeDate(p, 'created_at', r.createdAt)
    mergeDate(p, 'updated_at', r.pushedAt)
    if (repository.commits) {
      mergeDate(
        p,
        'last_commit_pushed_at',
        r.defaultBranchRef?.target?.committedDate
      )
      p.commit_count = repository.commits.total
      p.recent_commit_count = repository.commits.recent
    }
    maximum(p, 'star_count', r.stargazers.totalCount)
    maximum(p, 'fork_count', r.forks.totalCount)
    maximum(p, 'watchers_count', r.watchers.totalCount)
    maximum(p, 'pr_count', r.pullRequests.totalCount)
    maximum(p, 'open_issue_count', r.openIssues.totalCount)
    maximum(p, 'closed_issue_count', r.closedIssues.totalCount)
    maximum(p, 'contributor_count', repository.contributors.count)
    maximum(p, 'release_count', repository.releaseCount)
    for (const release of repository.releases) {
      if (
        release &&
        !release.draft &&
        !release.prerelease &&
        release.published_at &&
        (!p.latest_stable_release_published_at ||
          release.published_at > p.latest_stable_release_published_at)
      ) {
        p.latest_stable_release_published_at = release.published_at
        if (release.tag_name)
          p.latest_stable_release_number = release.tag_name.replace(/^v/, '')
      }
    }
    const downloads = releaseDownloads(repository, now)
    if (downloads.status === 'complete' && downloads.monthly !== undefined)
      monthly(p, 'github', downloads.monthly)
    else if (metadata.monthly_download_sources?.github !== undefined) {
      // Drop a stale GitHub contribution rather than keep an old rate.
      monthly(p, 'github', 0)
      delete metadata.monthly_download_sources.github
      if (
        p.monthly_downloads === 0 &&
        Object.keys(metadata.monthly_download_sources).length === 0
      )
        delete p.monthly_downloads
    }
    if (downloads.status === 'incomplete') {
      // Missing asset counts stay unknown rather than being reported as zero.
      this.dependencies.warn?.(
        `GitHub release asset count incomplete: ${p.github_id}`
      )
      return p
    }
    p.github_release_downloads = downloads.total
    return p
  }
}

/** Six-month cutoff on the same day of month, clamped to that month's length. */
function sixMonthsBefore(now: Date): Date {
  const cutoff = new Date(now)
  cutoff.setUTCDate(1)
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 6)
  const lastDay = new Date(
    Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)
  ).getUTCDate()
  cutoff.setUTCDate(Math.min(now.getUTCDate(), lastDay))
  return cutoff
}

function releaseDownloads(
  { releases, releaseCount }: Repository,
  now: Date
): ReleaseDownloads {
  if (releaseCount > releases.length) return { status: 'incomplete' }
  const cutoff = sixMonthsBefore(now)
  let total = 0
  let recent: number | undefined
  let first: Date | undefined
  for (const release of releases) {
    if (!release?.assets) return { status: 'incomplete' }
    const published = release.published_at
      ? new Date(release.published_at)
      : undefined
    const qualifies =
      !release.draft && !!published && published >= cutoff && published <= now
    if (qualifies && (!first || published < first)) first = published
    for (const asset of release.assets) {
      if (asset?.download_count == null) return { status: 'incomplete' }
      total += asset.download_count
      if (qualifies) recent = (recent ?? 0) + asset.download_count
    }
  }
  const months = monthsForRate(first?.toISOString(), now)
  return {
    status: 'complete',
    total,
    ...(months && recent !== undefined
      ? { monthly: Math.floor(recent / Math.min(6, months)) }
      : {})
  }
}
