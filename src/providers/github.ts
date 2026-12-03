import { Octokit } from '@octokit/rest'
import { retry } from '@octokit/plugin-retry'
import { throttling } from '@octokit/plugin-throttling'
import { z } from 'zod'
import { schemaDiagnostics } from '../diagnostics.ts'
import { validUrl } from '../escape.ts'
import { boundedFetch, type Dependencies } from '../http.ts'
import type { Project, ProjectMetadata, ReleaseDownloads } from '../model.ts'
import {
  copyProject,
  date,
  maximum,
  mergeMetadata,
  monthly,
  monthsForRate
} from '../metadata.ts'
import {
  commitsSchema,
  contributorsSchema,
  contributorsOverflowSchema,
  coreGraphqlSchema,
  graphqlSchema,
  hasResourceFault,
  licenseSchema,
  normalizeGraphql,
  restReleasesSchema,
  repositoryNotFoundSchema,
  repositoryBlockedSchema,
  type RepositoryDto
} from './github-schemas.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'

const githubIdSchema = nonEmptyStringSchema.refine((id) => {
  const [owner, repo] = id.split('/')
  return (
    /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9_.-]+$/.test(id) &&
    owner.length <= 39 &&
    !owner.includes('--') &&
    repo !== '.' &&
    repo !== '..'
  )
}, 'Must be GitHub owner/repo, not a URL')

function githubFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    github_id: githubIdSchema.optional(),
    updated_github_id: githubIdSchema.optional(),
    github_url: nonEmptyStringSchema.optional(),
    github_release_downloads: count,
    github_dependent_project_count: count,
    github_latest_release_published_at: date.optional()
  }
}

function githubHref(id: string): string | undefined {
  return githubIdSchema.safeParse(id).success
    ? `https://github.com/${id}`
    : undefined
}

export const githubDefinition: ProviderDefinition<
  'github',
  ReturnType<typeof githubFields>,
  true
> = {
  id: 'github',
  monthlyDownloads: true,
  fields: githubFields,
  enrich: (project, ctx) => ctx.github.enrich(project, ctx.now),
  presentation: {
    displayOrder: 0,
    label: 'GitHub',
    showWhen: 'url',
    select: (p) => ({
      id: p.github_id,
      url: p.github_url,
      metrics: [
        { kind: 'number', icon: '👨‍💻', value: p.contributor_count },
        { kind: 'number', icon: '🔀', value: p.fork_count },
        { kind: 'number', icon: '📥', value: p.github_release_downloads },
        { kind: 'number', icon: '📦', value: p.github_dependent_project_count },
        {
          kind: 'number',
          icon: '📋',
          value:
            p.open_issue_count && p.closed_issue_count
              ? p.open_issue_count + p.closed_issue_count
              : undefined,
          suffix:
            p.open_issue_count && p.closed_issue_count
              ? ` - ${Math.floor((p.open_issue_count / (p.open_issue_count + p.closed_issue_count)) * 100)}% open`
              : undefined
        },
        { kind: 'date', value: p.last_commit_pushed_at }
      ]
    }),
    href: githubHref,
    install: (id) => {
      const href = githubHref(id)
      return href ? `git clone ${href}` : undefined
    },
    installLeadingNewline: true
  }
}

const Client = Octokit.plugin(retry, throttling)
const query = `query($owner:String!,$repo:String!,$since:GitTimestamp!){
  repository(owner:$owner,name:$repo){
    name nameWithOwner description homepageUrl createdAt pushedAt isArchived
    packageJson:object(expression:"HEAD:package.json"){__typename}
    pyprojectToml:object(expression:"HEAD:pyproject.toml"){__typename}
    licenseInfo{spdxId}
    stargazers{totalCount} forks{totalCount} watchers{totalCount}
    openIssues:issues(states:OPEN){totalCount} closedIssues:issues(states:CLOSED){totalCount}
    pullRequests{totalCount}
    defaultBranchRef{target{... on Commit{
      committedDate history{totalCount} recent:history(since:$since){totalCount}
    }}}
    releases(first:100,orderBy:{field:CREATED_AT,direction:DESC}){
      totalCount pageInfo{hasNextPage} nodes{publishedAt tagName isDraft isPrerelease
        releaseAssets(first:100){nodes{downloadCount} pageInfo{hasNextPage}}
      }
    }
  }
}`
const coreQuery = `query($owner:String!,$repo:String!){
  repository(owner:$owner,name:$repo){
    name nameWithOwner description homepageUrl createdAt pushedAt isArchived
    packageJson:object(expression:"HEAD:package.json"){__typename}
    pyprojectToml:object(expression:"HEAD:pyproject.toml"){__typename}
    licenseInfo{spdxId}
    stargazers{totalCount} forks{totalCount} watchers{totalCount}
    openIssues:issues(states:OPEN){totalCount} closedIssues:issues(states:CLOSED){totalCount}
    pullRequests{totalCount}
    defaultBranchRef{target{... on Commit{committedDate}}}
    releases(first:1){totalCount}
  }
}`

// Rate-limit waits beyond this are not worth holding a scheduled job for.
const MAX_RATE_LIMIT_RETRIES = 2
const MAX_RATE_LIMIT_WAIT_SECONDS = 300

class GraphQLResourceError extends Error {}
class GitHubNotFoundError extends Error {}
type GitHubBlockReason = NonNullable<ProjectMetadata['github_block_reason']>
class GitHubBlockedError extends Error {
  readonly reason: GitHubBlockReason
  constructor(reason: GitHubBlockReason) {
    super()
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
class GitHubServerError extends GitHubRequestError {}

// SDK errors carry the HTTP response when GitHub actually answered.
const requestErrorSchema = z.object({
  status: z.number().optional(),
  response: z
    .object({
      status: z.number(),
      data: z.unknown(),
      headers: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
})

interface ApiResponse<T> {
  data: T
  link?: string
}

function repositoryParameters(id: string): { owner: string; repo: string } {
  if (!githubIdSchema.safeParse(id).success)
    throw new Error('Invalid GitHub repository ID')
  const [owner, repo] = id.split('/')
  return { owner, repo }
}

function linkPage(
  link: string | undefined,
  relation: 'next' | 'last'
): number | undefined {
  const match = link?.match(new RegExp(`<([^>]+)>;\\s*rel="${relation}"`))
  if (!match) return undefined
  const page = Number(new URL(match[1]).searchParams.get('page'))
  if (!Number.isSafeInteger(page) || page < 1)
    throw new Error('Invalid GitHub pagination')
  return page
}

// A per_page=1 listing exposes its total as the number of the last page.
function listCount(response: ApiResponse<unknown[]>): number {
  return linkPage(response.link, 'last') ?? response.data.length
}

function checkGraphql(raw: unknown): void {
  if (repositoryNotFoundSchema.safeParse(raw).success)
    throw new GitHubNotFoundError()
  if (hasResourceFault(raw)) throw new GraphQLResourceError()
}

export class GitHubProvider {
  private readonly client: InstanceType<typeof Client>
  private readonly cache = new Map<string, Promise<RepositoryDto>>()
  private readonly token: string
  private readonly dependencies: Dependencies

  constructor(token: string, dependencies: Dependencies = {}) {
    this.token = token
    this.dependencies = dependencies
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
      request: { fetch: boundedFetch(dependencies) },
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
    const id = project.github_id
    if (!id) return project
    if (!this.token) throw new Error('GitHub metadata requires a token')
    const key = id.toLowerCase()
    let pending = this.cache.get(key)
    if (!pending) {
      pending = this.collect(id, now)
      this.cache.set(key, pending)
    }
    try {
      return this.merge(project, await pending, now)
    } catch (error) {
      if (
        !(error instanceof GitHubNotFoundError) &&
        !(error instanceof GitHubBlockedError)
      )
        throw error
      const unavailable = copyProject(project)
      const metadata = (unavailable.metadata ??= {})
      delete metadata.github_block_reason
      metadata.github_unavailable =
        error instanceof GitHubBlockedError ? 'blocked' : 'not_found'
      if (error instanceof GitHubBlockedError)
        metadata.github_block_reason = error.reason
      this.dependencies.warn?.(
        `GitHub repository unavailable to current credentials: ${id} (${error instanceof GitHubBlockedError ? `blocked: ${error.reason}` : 'not_found'})`
      )
      return unavailable
    }
  }

  private async request<T>(
    id: string,
    route: string,
    parameters: Record<string, unknown>,
    schema: z.ZodType<T>,
    context = 'metadata'
  ): Promise<ApiResponse<T>> {
    const signal = this.dependencies.signal
    signal?.throwIfAborted()
    let response
    try {
      response = await this.client.request(route, {
        ...parameters,
        request: { signal }
      })
    } catch (error) {
      signal?.throwIfAborted()
      const failure = requestErrorSchema.safeParse(error).data
      if (route === 'POST /graphql' && failure?.response?.status === 200)
        checkGraphql(failure.response.data)
      const blocked = repositoryBlockedSchema.safeParse(error)
      if (blocked.success)
        throw new GitHubBlockedError(blocked.data.response.data.block.reason)
      const status = failure?.status
      const requestId = failure?.response?.headers?.['x-github-request-id']
      const message = `GitHub ${context} request failed for ${id}${status ? ` (HTTP ${status})` : ''}${typeof requestId === 'string' ? `; requestId=${requestId}` : ''}`
      // Only an actual server response counts; transport failures are also reported as 500.
      throw status !== undefined && status >= 500 && failure?.response
        ? new GitHubServerError(status, message, { cause: error })
        : new GitHubRequestError(status, message, { cause: error })
    }
    if (route === 'POST /graphql') checkGraphql(response.data)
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

  private async collect(id: string, now: Date): Promise<RepositoryDto> {
    const parameters = repositoryParameters(id)
    const since = new Date(now.getTime() - 90 * 86_400_000).toISOString()
    let result: RepositoryDto
    try {
      result = normalizeGraphql(
        (
          await this.request(
            id,
            'POST /graphql',
            { query, variables: { ...parameters, since } },
            graphqlSchema
          )
        ).data
      )
    } catch (error) {
      if (
        !(error instanceof GraphQLResourceError) &&
        !(error instanceof GitHubServerError)
      )
        throw error
      this.dependencies.warn?.(
        `GitHub query recovery for ${id}: ${error instanceof GraphQLResourceError ? 'resource-limit' : `server-error HTTP ${error.status}`}; collecting reduced core query and REST heavy sections`
      )
      result = await this.collectReduced(id, parameters, since)
    }
    const canonical = repositoryParameters(result.nameWithOwner ?? id)
    const { releases } = result
    if (
      releases.hasNextPage ||
      (releases.totalCount ?? 0) > (releases.nodes?.length ?? 0) ||
      releases.nodes?.some(
        (release) => release?.releaseAssets?.pageInfo?.hasNextPage
      )
    )
      result.releases = await this.collectReleases(id, canonical)
    result.licenseUrl = await this.collectLicenseUrl(id, canonical)
    result.contributors = await this.collectContributors(id, canonical)
    return result
  }

  private async collectReduced(
    id: string,
    parameters: { owner: string; repo: string },
    since: string
  ): Promise<RepositoryDto> {
    const r = (
      await this.request(
        id,
        'POST /graphql',
        { query: coreQuery, variables: parameters },
        coreGraphqlSchema,
        'core metadata'
      )
    ).data.data.repository
    const canonical = repositoryParameters(r.nameWithOwner ?? id)
    const releases = await this.collectReleases(id, canonical)
    let defaultBranchRef: z.infer<
      typeof graphqlSchema
    >['data']['repository']['defaultBranchRef'] = null
    if (r.defaultBranchRef?.target) {
      const commits = 'GET /repos/{owner}/{repo}/commits'
      const all = await this.request(
        id,
        commits,
        { ...canonical, per_page: 1 },
        commitsSchema,
        'commits'
      )
      const recent = await this.request(
        id,
        commits,
        { ...canonical, per_page: 1, since },
        commitsSchema,
        'commits'
      )
      defaultBranchRef = {
        target: {
          committedDate: r.defaultBranchRef.target.committedDate,
          history: { totalCount: listCount(all) },
          recent: { totalCount: listCount(recent) }
        }
      }
    }
    return normalizeGraphql({
      data: {
        repository: {
          ...r,
          defaultBranchRef,
          releases: {
            totalCount: releases.totalCount ?? r.releases.totalCount,
            nodes: releases.nodes,
            pageInfo: { hasNextPage: false }
          }
        }
      }
    })
  }

  // Release listings embed their assets, so each page costs one request.
  private async collectReleases(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<RepositoryDto['releases']> {
    const nodes: NonNullable<RepositoryDto['releases']['nodes']> = []
    for (let page: number | undefined = 1; page !== undefined;) {
      const response = await this.request(
        id,
        'GET /repos/{owner}/{repo}/releases',
        { ...parameters, per_page: 100, page },
        restReleasesSchema,
        'releases'
      )
      for (const release of response.data)
        nodes.push(
          release && {
            publishedAt: release.published_at,
            tagName: release.tag_name,
            isDraft: release.draft,
            isPrerelease: release.prerelease,
            releaseAssets: release.assets && {
              nodes: release.assets.map(
                (asset) => asset && { downloadCount: asset.download_count }
              ),
              pageInfo: { hasNextPage: false }
            }
          }
        )
      const next = linkPage(response.link, 'next')
      if (next !== undefined && next <= page)
        throw new Error(`Invalid GitHub pagination for ${id}`)
      page = next
    }
    return { nodes, hasNextPage: false, totalCount: nodes.length }
  }

  private async collectLicenseUrl(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<string | undefined> {
    try {
      const { html_url } = (
        await this.request(
          id,
          'GET /repos/{owner}/{repo}/license',
          parameters,
          licenseSchema,
          'license'
        )
      ).data
      return validUrl(html_url) ? html_url : undefined
    } catch (error) {
      if (error instanceof GitHubRequestError && error.status === 404)
        return undefined
      throw error
    }
  }

  private async collectContributors(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<number | undefined> {
    try {
      return listCount(
        await this.request(
          id,
          'GET /repos/{owner}/{repo}/contributors',
          { ...parameters, per_page: 1, anon: 'true' },
          contributorsSchema,
          'contributor'
        )
      )
    } catch (error) {
      if (
        error instanceof GitHubRequestError &&
        contributorsOverflowSchema.safeParse(error.cause).success
      ) {
        this.dependencies.warn?.(
          `GitHub contributor count unavailable for ${id}: contributor list too large`
        )
        return undefined
      }
      throw error
    }
  }

  private merge(project: Project, r: RepositoryDto, now: Date): Project {
    const p = copyProject(project)
    const metadata = (p.metadata ??= {})
    delete metadata.github_unavailable
    delete metadata.github_block_reason
    for (const [exists, file, field] of [
      [r.hasPackageJson, 'package.json', 'npm_id'],
      [r.hasPyprojectToml, 'pyproject.toml', 'pypi_id']
    ] as const)
      if (exists && !p[field])
        this.dependencies.warn?.(
          `GitHub repository ${p.github_id} has root ${file} but no ${field}; registry downloads are not collected`
        )
    p.github_url = `https://github.com/${project.github_id}`
    if (!validUrl(p.homepage)) p.homepage = undefined
    p.name ||= r.name ?? ''
    mergeMetadata(p, { description: r.description, homepage: r.homepage })
    p.homepage ||= p.github_url
    if (!p.license && r.license) p.license = r.license
    if (!p.license_url && r.licenseUrl) p.license_url = r.licenseUrl
    if (
      r.nameWithOwner &&
      r.nameWithOwner.toLowerCase() !== project.github_id?.toLowerCase()
    )
      p.updated_github_id = r.nameWithOwner
    if (r.archived !== undefined) p.archived = r.archived
    date(p, 'created_at', r.createdAt)
    date(p, 'updated_at', r.pushedAt)
    date(p, 'last_commit_pushed_at', r.commit?.date)
    if (r.commit) {
      p.commit_count = r.commit.total
      p.recent_commit_count = r.commit.recent
    }
    maximum(p, 'star_count', r.stars)
    maximum(p, 'fork_count', r.forks)
    maximum(p, 'watchers_count', r.watchers)
    maximum(p, 'pr_count', r.pullRequests)
    maximum(p, 'open_issue_count', r.openIssues)
    maximum(p, 'closed_issue_count', r.closedIssues)
    maximum(p, 'contributor_count', r.contributors)
    maximum(p, 'release_count', r.releases.totalCount)
    for (const release of r.releases.nodes ?? []) {
      if (
        release &&
        !release.isDraft &&
        !release.isPrerelease &&
        release.publishedAt &&
        (!p.latest_stable_release_published_at ||
          release.publishedAt > p.latest_stable_release_published_at)
      ) {
        p.latest_stable_release_published_at = release.publishedAt
        if (release.tagName)
          p.latest_stable_release_number = release.tagName.replace(/^v/, '')
      }
    }
    const downloads = releaseDownloads(r, now)
    if (downloads.status === 'complete' && downloads.monthly !== undefined)
      monthly(p, 'github', downloads.monthly)
    else if (metadata.monthly_download_sources?.github !== undefined) {
      monthly(p, 'github', 0)
      delete metadata.monthly_download_sources!.github
      if (
        p.monthly_downloads === 0 &&
        Object.keys(metadata.monthly_download_sources!).length === 0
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

function releaseDownloads(r: RepositoryDto, now: Date): ReleaseDownloads {
  const { nodes, hasNextPage, totalCount } = r.releases
  if (
    !nodes ||
    hasNextPage !== false ||
    (totalCount !== undefined && totalCount > nodes.length)
  )
    return { status: 'incomplete' }
  let total = 0
  let recent: number | undefined
  let first: string | undefined
  const cutoff = new Date(now)
  cutoff.setUTCDate(1)
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 6)
  const lastDay = new Date(
    Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)
  ).getUTCDate()
  cutoff.setUTCDate(Math.min(now.getUTCDate(), lastDay))
  for (const release of nodes) {
    if (
      !release ||
      !release.releaseAssets?.nodes ||
      release.releaseAssets.pageInfo?.hasNextPage !== false
    )
      return { status: 'incomplete' }
    const published = release.publishedAt
      ? new Date(release.publishedAt)
      : undefined
    const qualifies =
      !release.isDraft && published && published >= cutoff && published <= now
    if (qualifies && (!first || published.toISOString() < first))
      first = published.toISOString()
    for (const asset of release.releaseAssets.nodes) {
      if (asset?.downloadCount == null) return { status: 'incomplete' }
      total += asset.downloadCount
      if (qualifies) recent = (recent ?? 0) + asset.downloadCount
    }
  }
  const months = monthsForRate(first, now)
  return {
    status: 'complete',
    total,
    ...(months && recent !== undefined
      ? { monthly: Math.floor(recent / Math.min(6, months)) }
      : {})
  }
}
