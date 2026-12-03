import { Octokit } from '@octokit/rest'
import { retry } from '@octokit/plugin-retry'
import { throttling } from '@octokit/plugin-throttling'
import { z } from 'zod'
import { responseDiagnostics, schemaDiagnostics } from '../diagnostics.ts'
import { validUrl } from '../escape.ts'
import {
  boundedFetch,
  DEFAULT_RATE_LIMIT_BUDGET_MS,
  type Dependencies
} from '../http.ts'
import { retryWait, systemClock } from '../http-rate-limit.ts'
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
  errorStatusSchema,
  graphqlExceptionSchema,
  graphqlSchema,
  hasResourceFault,
  licenseSchema,
  normalizeGraphql,
  restReleasesSchema,
  restAssetsSchema,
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
  enrich: (project, ctx) =>
    ctx.github.enrich(
      project,
      ctx.now,
      ctx.previous,
      ctx.singleDownloadSource === 'github'
    ),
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

const Client = Octokit.plugin(
  (client) => {
    // Observe decoded success bodies before SDK GraphQL handling (including malformed null).
    client.hook.after('request', (response, options) => {
      ;(options.request.inspectResponse as (raw: unknown) => void)(
        response.data
      )
    })
  },
  retry,
  throttling
)
const query = `query($owner:String!,$repo:String!,$since:GitTimestamp!){
  repository(owner:$owner,name:$repo){
    name nameWithOwner description homepageUrl createdAt pushedAt isArchived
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
    licenseInfo{spdxId}
    stargazers{totalCount} forks{totalCount} watchers{totalCount}
    openIssues:issues(states:OPEN){totalCount} closedIssues:issues(states:CLOSED){totalCount}
    pullRequests{totalCount}
    defaultBranchRef{target{... on Commit{committedDate}}}
    releases(first:1){totalCount}
  }
}`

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
interface ApiResponse<T> {
  data: T
  link?: string
  status: number
}
type LimitWait = (
  after: number,
  count: number,
  kind: string
) => Promise<boolean>

function repositoryParameters(id: string): { owner: string; repo: string } {
  if (!githubIdSchema.safeParse(id).success)
    throw new Error('Invalid GitHub repository ID')
  const [owner, repo] = id.split('/')
  return { owner, repo }
}

function paginationPage(
  link: string | undefined,
  relation: 'next' | 'last',
  current = 0
): number | undefined {
  if (!link) return undefined
  const matches = [...link.matchAll(/<([^>]+)>;\s*rel="([^"]+)"/g)].filter(
    (match) => match[2] === relation
  )
  if (!matches.length) {
    if (link.includes(`rel="${relation}"`))
      throw new Error('Invalid GitHub pagination')
    if (
      relation === 'next' &&
      (paginationPage(link, 'last') ?? current) > current
    )
      throw new Error('Invalid GitHub pagination: missing next page')
    return undefined
  }
  if (matches.length !== 1) throw new Error('Invalid GitHub pagination')
  const url = new URL(matches[0][1])
  const rawPage = url.searchParams.get('page')
  const page = Number(rawPage)
  if (
    url.origin !== 'https://api.github.com' ||
    url.username ||
    url.password ||
    !rawPage ||
    !/^\d+$/.test(rawPage) ||
    !Number.isSafeInteger(page) ||
    page <= current
  )
    throw new Error('Invalid GitHub pagination')
  return page
}

function noQuota(response: Response | undefined): boolean {
  return (
    !!response &&
    !response.headers.has('retry-after') &&
    response.headers.get('x-ratelimit-remaining') !== '0'
  )
}

export class GitHubProvider {
  private readonly client: InstanceType<typeof Client>
  private readonly cache = new Map<string, Promise<RepositoryDto>>()
  private readonly token: string
  private readonly dependencies: Dependencies

  constructor(token: string, dependencies: Dependencies = {}) {
    this.token = token
    this.dependencies = dependencies
    this.client = new Client({
      auth: token || undefined,
      request: { timeout: dependencies.timeoutMs ?? 15_000 },
      // SDK Bottleneck sleeps cannot be cancelled; SDK chooses retries, our request closure waits.
      retry: {
        retries: dependencies.retries ?? 9,
        retryAfterBaseValue: 0,
        doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451]
      },
      throttle: {
        id: crypto.randomUUID(),
        retryAfterBaseValue: 0,
        onRateLimit: (after, options, _client, count) =>
          (options.request.limitWait as LimitWait)(after, count, 'primary'),
        onSecondaryRateLimit: (after, options, _client, count) =>
          (options.request.limitWait as LimitWait)(after, count, 'secondary')
      },
      log: { debug() {}, info() {}, warn() {}, error() {} }
    })
  }

  async enrich(
    project: Project,
    now: Date,
    previous?: Project,
    allowLegacyAggregate = false
  ): Promise<Project> {
    const id = project.github_id
    if (!id) return project
    if (!this.token) throw new Error('GitHub metadata requires a token')
    this.dependencies.signal?.throwIfAborted()
    const key = id.toLowerCase()
    let pending = this.cache.get(key)
    if (!pending) {
      pending = this.collect(id, now)
      this.cache.set(key, pending)
    }
    let repository: RepositoryDto
    try {
      repository = await pending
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
    const result = this.merge(project, repository, now)
    if (result.metadata?.github_release_downloads_incomplete && previous) {
      const source = previous.metadata?.monthly_download_sources?.github
      if (source !== undefined) monthly(result, 'github', source)
      else if (
        project.monthly_downloads === undefined &&
        previous.monthly_downloads !== undefined
      ) {
        if (
          !allowLegacyAggregate ||
          Object.keys(previous.metadata?.monthly_download_sources ?? {}).some(
            (key) => key !== 'github'
          )
        )
          throw new Error(
            `Incomplete GitHub downloads for ${project.name}: previous multi-source aggregate has no GitHub contribution`
          )
        monthly(result, 'github', previous.monthly_downloads)
      } else return result
      if (
        project.github_release_downloads === undefined &&
        previous.github_release_downloads !== undefined
      )
        result.github_release_downloads = previous.github_release_downloads
      result.metadata.stale_fields = [
        ...new Set([
          ...(result.metadata.stale_fields ?? []),
          'monthly_downloads',
          'github_release_downloads'
        ])
      ]
      result.metadata.stale_reason =
        'Incomplete GitHub release assets; retained previous GitHub contribution'
      this.dependencies.warn?.(
        `Incomplete GitHub assets for ${project.name}; retaining previous GitHub download contribution`
      )
    }
    return result
  }

  private async request<T>(
    id: string,
    route: string,
    parameters: Record<string, unknown>,
    schema: z.ZodType<T>,
    context = 'metadata',
    proof?: { signal: AbortSignal; deadline: number }
  ): Promise<ApiResponse<T>> {
    const clock = this.dependencies.clock ?? systemClock
    const controller = new AbortController()
    const signal = AbortSignal.any([
      controller.signal,
      ...(this.dependencies.signal ? [this.dependencies.signal] : []),
      ...(proof ? [proof.signal] : [])
    ])
    const deadline =
      proof?.deadline ??
      clock.now() +
        (this.dependencies.rateLimitBudgetMs ?? DEFAULT_RATE_LIMIT_BUDGET_MS)
    let attempts = 0
    let response: Response | undefined
    let decoded: { raw: unknown } | undefined
    let kind = 'unknown'
    let rateRetry = false
    let retryAt: number | undefined
    const diagnostics = () =>
      `operation=${route} (${context}), ${response ? `${responseDiagnostics(response)}, ` : ''}type=${kind}, attempts=${attempts}`
    const failure = (reason: string, cause?: unknown) =>
      new GitHubRequestError(
        response?.status,
        `GitHub metadata request failed for ${id}${response ? ` (HTTP ${response.status})` : ''}: ${reason}${retryAt !== undefined ? `; retry at ${new Date(retryAt).toISOString()}` : ''}; ${diagnostics()}`,
        cause === undefined ? undefined : { cause }
      )
    const wait = async (ms: number) => {
      signal.throwIfAborted()
      retryAt = clock.now() + ms
      if (!Number.isFinite(ms) || retryAt >= deadline) {
        const error = failure(
          'server retry time exceeds remaining rate-limit wait budget'
        )
        controller.abort(error)
        throw error
      }
      await clock.sleep(ms, signal)
      signal.throwIfAborted()
    }
    const limitWait: LimitWait = async (after, count, type) => {
      kind = type
      if (proof || signal.aborted) return false
      retryAt =
        clock.now() +
        Math.max(after * 1000, response ? (retryWait(response, clock) ?? 0) : 0)
      if (count >= Math.min(this.dependencies.retries ?? 2, 2)) {
        controller.abort(failure('rate-limit retries exhausted'))
        return false
      }
      try {
        const ms = retryAt - clock.now()
        this.dependencies.warn?.(
          `GitHub metadata retry for ${id} (HTTP ${response?.status}); retry at ${new Date(retryAt).toISOString()}; ${diagnostics()}`
        )
        await wait(ms)
        rateRetry = true
        return true
      } catch {
        return false
      }
    }
    const requestFetch = boundedFetch(this.dependencies)
    const fetch: typeof globalThis.fetch = async (input, init) => {
      signal.throwIfAborted()
      if (attempts && !rateRetry) await wait(attempts ** 2 * 1000)
      rateRetry = false
      response = undefined
      decoded = undefined
      kind = 'unknown'
      attempts++
      response = await requestFetch(input, { ...init, signal })
      return response
    }
    const timer = setTimeout(
      () => {
        retryAt ??= deadline
        controller.abort(failure('rate-limit wait budget exhausted'))
      },
      Math.max(0, deadline - clock.now())
    )
    let abort!: () => void
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    try {
      let result
      try {
        signal.throwIfAborted()
        result = await Promise.race([
          this.client.request(route, {
            ...parameters,
            request: {
              signal,
              fetch,
              limitWait,
              inspectResponse: (raw: unknown) => {
                decoded = { raw }
              },
              ...(proof ? { retries: 0 } : {})
            }
          }),
          cancelled
        ])
      } catch (error) {
        if (signal.aborted) throw signal.reason
        const status = errorStatusSchema.safeParse(error).data?.status
        if (
          response?.status === 403 &&
          context === 'contributor' &&
          noQuota(response) &&
          contributorsOverflowSchema.safeParse(error).success
        ) {
          this.dependencies.warn?.(
            `GitHub contributor count unavailable for ${id}: contributor list too large`
          )
          return { data: schema.parse([]), status: 403 }
        }
        const blocked = repositoryBlockedSchema.safeParse(error)
        if (response?.status === 451 && noQuota(response) && blocked.success) {
          if (proof)
            throw new GitHubBlockedError(
              blocked.data.response.data.block.reason
            )
          if (route === 'POST /graphql') {
            await this.request(
              id,
              'GET /repos/{owner}/{repo}',
              repositoryParameters(id),
              z.unknown(),
              'blocked proof',
              { signal, deadline }
            )
            throw failure('repository block was not independently confirmed')
          }
        }
        const exception = graphqlExceptionSchema.safeParse(error)
        if (
          route === 'POST /graphql' &&
          response?.status === 200 &&
          exception.success
        ) {
          if (
            repositoryNotFoundSchema.safeParse(exception.data.response.data)
              .success
          )
            throw new GitHubNotFoundError()
          if (hasResourceFault(exception.data.response.data))
            throw new GraphQLResourceError()
        }
        if (response?.status === 200 && decoded) {
          const parsed = schema.safeParse(decoded.raw)
          if (!parsed.success)
            throw new Error(
              `Invalid GitHub ${context} response for ${id} (HTTP 200); ${schemaDiagnostics(decoded.raw, parsed.error, true)}; ${diagnostics()}`
            )
        }
        if (
          !proof &&
          response &&
          response.status >= 500 &&
          status === response.status
        )
          throw new GitHubServerError(
            status,
            failure('server retries exhausted').message
          )
        if (status === 429 && response)
          retryAt = clock.now() + (retryWait(response, clock) ?? 0)
        throw failure(
          status === 403
            ? 'forbidden'
            : status === 429
              ? 'rate limit not identified by SDK throttling; no safe retry scheduled'
              : status === 200
                ? 'SDK response handling failed'
                : 'network/SDK failure',
          error
        )
      }
      const raw: unknown = result.data
      if (route === 'POST /graphql' && result.status === 200) {
        if (repositoryNotFoundSchema.safeParse(raw).success)
          throw new GitHubNotFoundError()
        if (hasResourceFault(raw)) throw new GraphQLResourceError()
      }
      const parsed = schema.safeParse(
        result.status === 204 && context === 'contributor' ? [] : raw
      )
      if (!parsed.success)
        throw new Error(
          `Invalid GitHub ${context} response for ${id} (HTTP ${result.status}); ${schemaDiagnostics(raw, parsed.error, true)}; ${diagnostics()}`
        )
      const link = result.headers.link
      if (link !== undefined && typeof link !== 'string')
        throw new Error(`Invalid GitHub pagination for ${id}`)
      return { data: parsed.data, link, status: result.status }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  private async collect(id: string, now: Date): Promise<RepositoryDto> {
    const [owner, repo] = id.split('/')
    const parameters = { owner, repo }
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
    if (
      result.releases.hasNextPage ||
      (result.releases.totalCount !== undefined &&
        result.releases.nodes &&
        result.releases.totalCount > result.releases.nodes.length) ||
      result.releases.nodes?.some(
        (release) => release?.releaseAssets?.pageInfo?.hasNextPage
      )
    ) {
      result.releases = await this.collectReleases(id, canonical)
    }
    try {
      const evidence = (
        await this.request(
          id,
          'GET /repos/{owner}/{repo}/license',
          canonical,
          licenseSchema,
          'license'
        )
      ).data.html_url
      if (validUrl(evidence)) result.licenseUrl = evidence
    } catch (error) {
      if (!(error instanceof GitHubRequestError) || error.status !== 404)
        throw error
    }
    const contributors = await this.request(
      id,
      'GET /repos/{owner}/{repo}/contributors',
      { ...canonical, per_page: 1, anon: 'true' },
      contributorsSchema,
      'contributor'
    )
    if (contributors.status !== 403) {
      const last = paginationPage(contributors.link, 'last')
      if (
        last !== undefined ||
        paginationPage(contributors.link, 'next', 1) === undefined
      )
        result.contributors = last ?? contributors.data.length
    }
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
      const all = await this.collectCommits(id, canonical)
      const recent = await this.collectCommits(id, { ...canonical, since })
      defaultBranchRef = {
        target: {
          committedDate: r.defaultBranchRef.target.committedDate,
          history: { totalCount: all.total },
          recent: { totalCount: recent.total }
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
      for (const release of response.data) {
        if (!release) {
          nodes.push(null)
          continue
        }
        const assets: { downloadCount: number | null | undefined }[] = []
        for (let assetPage: number | undefined = 1; assetPage !== undefined;) {
          const response = await this.request(
            id,
            'GET /repos/{owner}/{repo}/releases/{release_id}/assets',
            {
              ...parameters,
              release_id: release.id,
              per_page: 100,
              page: assetPage
            },
            restAssetsSchema,
            'release assets'
          )
          for (const asset of response.data)
            assets.push({ downloadCount: asset?.download_count })
          assetPage = paginationPage(response.link, 'next', assetPage)
        }
        nodes.push({
          publishedAt: release.published_at,
          tagName: release.tag_name,
          isDraft: release.draft,
          isPrerelease: release.prerelease,
          releaseAssets: { nodes: assets, pageInfo: { hasNextPage: false } }
        })
      }
      page = paginationPage(response.link, 'next', page)
    }
    return { nodes, hasNextPage: false, totalCount: nodes.length }
  }

  private async collectCommits(
    id: string,
    parameters: Record<string, unknown>
  ) {
    const response = await this.request(
      id,
      'GET /repos/{owner}/{repo}/commits',
      { ...parameters, per_page: 1 },
      commitsSchema,
      'commits'
    )
    const last = paginationPage(response.link, 'last')
    if (
      last === undefined &&
      paginationPage(response.link, 'next', 1) !== undefined
    )
      throw new Error(`Unknown GitHub commit count for ${id}`)
    return {
      total: last ?? response.data.length,
      date: response.data[0]?.commit?.committer?.date
    }
  }

  private merge(project: Project, r: RepositoryDto, now: Date): Project {
    const p = copyProject(project)
    const metadata = (p.metadata ??= {})
    delete metadata.github_unavailable
    delete metadata.github_block_reason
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
    const downloads = this.releaseDownloads(r, now)
    if (downloads.status === 'incomplete') {
      metadata.github_release_downloads_incomplete = true
      this.dependencies.warn?.(
        `GitHub release asset count incomplete: ${p.github_id}`
      )
      return p
    }
    delete metadata.github_release_downloads_incomplete
    if (
      metadata.stale_fields?.some((field) =>
        ['monthly_downloads', 'github_release_downloads'].includes(field)
      )
    ) {
      metadata.stale_fields = metadata.stale_fields.filter(
        (field) =>
          !['monthly_downloads', 'github_release_downloads'].includes(field)
      )
      if (!metadata.stale_fields.length) {
        delete metadata.stale_fields
        delete metadata.stale_reason
      }
    }
    p.github_release_downloads = downloads.total
    if (downloads.monthly !== undefined) monthly(p, 'github', downloads.monthly)
    return p
  }

  private releaseDownloads(r: RepositoryDto, now: Date): ReleaseDownloads {
    const { nodes, hasNextPage, totalCount } = r.releases
    if (
      !nodes ||
      hasNextPage !== false ||
      (totalCount !== undefined && totalCount > nodes.length)
    )
      return { status: 'incomplete' }
    let total = 0
    let first: string | undefined
    for (const release of nodes) {
      if (
        !release ||
        !release.releaseAssets?.nodes ||
        release.releaseAssets.pageInfo?.hasNextPage !== false
      )
        return { status: 'incomplete' }
      if (release.publishedAt && (!first || release.publishedAt < first))
        first = release.publishedAt
      for (const asset of release.releaseAssets.nodes) {
        if (asset?.downloadCount == null) return { status: 'incomplete' }
        total += asset.downloadCount
      }
    }
    const months = monthsForRate(first, now)
    return {
      status: 'complete',
      total,
      ...(months ? { monthly: Math.floor(total / months) } : {})
    }
  }
}
