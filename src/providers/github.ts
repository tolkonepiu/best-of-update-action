import { Octokit } from '@octokit/rest'
import { retry } from '@octokit/plugin-retry'
import { throttling, type ThrottlingOptions } from '@octokit/plugin-throttling'
import { setTimeout as delay } from 'node:timers/promises'
import type { z } from 'zod'
import { responseDiagnostics, schemaDiagnostics } from '../diagnostics.ts'
import {
  boundedFetch,
  DEFAULT_RATE_LIMIT_BUDGET_MS,
  type Dependencies
} from '../http.ts'
import type { Project, ProjectMetadata, ReleaseDownloads } from '../model.ts'
import {
  copyProject,
  date,
  maximum,
  mergeMetadata,
  monthly,
  monthsSince,
  validUrl
} from '../metadata.ts'
import {
  commitsSchema,
  contributorsSchema,
  coreGraphqlSchema,
  errorStatusSchema,
  graphqlExceptionSchema,
  graphqlSchema,
  hasResourceFault,
  licenseSchema,
  normalizeGraphql,
  restReleasesSchema,
  restRepositorySchema,
  repositoryNotFoundSchema,
  repositoryBlockedSchema,
  restRepositoryNotFoundSchema,
  serverResponseErrorSchema,
  type RepositoryDto
} from './github-schemas.ts'
import type { MetadataProvider } from './types.ts'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema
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

function githubFields(date: z.ZodType<string>) {
  return {
    github_id: githubIdSchema.optional(),
    updated_github_id: githubIdSchema.optional(),
    github_url: nonEmptyStringSchema.optional(),
    github_release_downloads: nonNegativeNumberSchema.optional(),
    github_dependent_project_count: nonNegativeNumberSchema.optional(),
    github_latest_release_published_at: date.optional()
  }
}

function githubHref(id: string): string | undefined {
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9_.-]+$/.test(id)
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
  create: ({ token, deps }): MetadataProvider<Project, 'github'> =>
    new GitHubProvider(token, deps),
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

class GraphQLResourceError extends Error {
  constructor(id: string) {
    super(`GitHub query resource limit for ${id}`)
  }
}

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
  readonly status?: number
  constructor(
    id: string,
    status?: number,
    reason?: string,
    retryAt?: number,
    diagnostics?: string
  ) {
    super(
      `GitHub metadata request failed for ${id}${status ? ` (HTTP ${status})` : ''}${reason ? `: ${reason}` : ''}${retryAt !== undefined ? `; retry at ${new Date(retryAt).toISOString()}` : ''}${diagnostics ? `; ${diagnostics}` : ''}`
    )
    this.status = status
  }
}

class GitHubServerError extends GitHubRequestError {
  readonly attempts: number
  constructor(budget: RequestBudget, status: number) {
    super(budget.id, status, undefined, undefined, diagnostics(budget))
    this.attempts = budget.attempts
  }
}

interface ApiResponse<T> {
  data: T
  link?: string
  status: number
}

interface RequestBudget {
  readonly id: string
  readonly operation: string
  response?: string
  readonly controller: AbortController
  readonly startedAt: number
  readonly deadline: number
  readonly budgetMs: number
  scheduledWaitMs: number
  retries: number
  attempts: number
  kind: LimitKind
  quota: Quota
  rateLimitHeaders: boolean
  waitMs?: number
  status?: number
  serverRetryAt?: number
  retryAt?: number
  failure?: GitHubRequestError
}

type LimitKind = 'primary' | 'secondary' | 'unknown'
interface Quota {
  limit?: number
  remaining?: number
  used?: number
  reset?: string
  resource?: string
  retryAfter?: number | string
}

const quotaResources = new Set([
  'core',
  'graphql',
  'search',
  'code_search',
  'integration_manifest',
  'source_import',
  'code_scanning_upload',
  'actions_runner_registration',
  'scim',
  'dependency_snapshots',
  'audit_log',
  'audit_log_streaming'
])

function headerNumber(value: string | null): number | undefined {
  if (!value || !/^\d+(?:\.\d+)?$/.test(value.trim())) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function utc(value: number): string | undefined {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

function diagnostics(budget: RequestBudget): string {
  const fields: (keyof Quota)[] = [
    'limit',
    'remaining',
    'used',
    'reset',
    'resource',
    'retryAfter'
  ]
  const quota = fields.flatMap((name) =>
    budget.quota[name] !== undefined ? [`${name}=${budget.quota[name]}`] : []
  )
  return [
    `operation=${budget.operation}`,
    ...(budget.response ? [budget.response] : []),
    `type=${budget.kind}`,
    `attempts=${budget.attempts}`,
    `rateLimitRetryCount=${budget.retries}`,
    ...(budget.waitMs !== undefined ? [`waitMs=${budget.waitMs}`] : []),
    ...quota
  ].join(', ')
}

type LimitOptions = Parameters<NonNullable<ThrottlingOptions['onRateLimit']>>[1]

function repositoryParameters(id: string): { owner: string; repo: string } {
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(id) ||
    id.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Error('Invalid GitHub repository ID')
  }
  const [owner, repo] = id.split('/')
  return { owner, repo }
}

export class GitHubProvider implements MetadataProvider {
  readonly id = 'github'
  private readonly client: InstanceType<typeof Client>
  private readonly authenticated: boolean
  private readonly dependencies: Dependencies
  private readonly cache = new Map<string, Promise<RepositoryDto>>()
  private readonly budgets = new WeakMap<AbortSignal, RequestBudget>()

  constructor(token: string, dependencies: Dependencies = {}) {
    this.authenticated = !!token
    this.dependencies = dependencies
    const fetch = boundedFetch(dependencies)
    const requestFetch: typeof globalThis.fetch = async (input, init) => {
      init?.signal?.throwIfAborted()
      const budget = init?.signal ? this.budgets.get(init.signal) : undefined
      if (budget) budget.attempts++
      const response = await fetch(input, init)
      if (budget) this.observeResponse(budget, response)
      return response
    }
    this.client = new Client({
      auth: token || undefined,
      request: {
        fetch: requestFetch,
        timeout: dependencies.timeoutMs ?? 15_000
      },
      retry: {
        retries: dependencies.retries ?? 9,
        // Rate limits belong to throttling; quadratic 429 retries can ignore server waits.
        doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451]
      },
      throttle: {
        onRateLimit: (after, options, _client, count) =>
          this.retryLimit('primary', after, options, count),
        onSecondaryRateLimit: (after, options, _client, count) =>
          this.retryLimit('secondary', after, options, count)
      },
      log: { debug() {}, info() {}, warn() {}, error() {} }
    })
  }

  private now(): number {
    return this.dependencies.clock?.now() ?? Date.now()
  }

  private observeResponse(budget: RequestBudget, response: Response): void {
    budget.status = response.status
    budget.response = responseDiagnostics(response)
    budget.kind = 'unknown'
    budget.waitMs = undefined
    const resource = response.headers.get('x-ratelimit-resource')
    const retryAfter = response.headers.get('retry-after')
    const resetSeconds = headerNumber(response.headers.get('x-ratelimit-reset'))
    budget.quota = {
      limit: headerNumber(response.headers.get('x-ratelimit-limit')),
      remaining: headerNumber(response.headers.get('x-ratelimit-remaining')),
      used: headerNumber(response.headers.get('x-ratelimit-used')),
      reset: resetSeconds !== undefined ? utc(resetSeconds * 1000) : undefined,
      resource: resource && quotaResources.has(resource) ? resource : undefined,
      retryAfter:
        headerNumber(retryAfter) ??
        (retryAfter ? utc(Date.parse(retryAfter)) : undefined)
    }
    budget.rateLimitHeaders =
      budget.quota.remaining === 0 || response.headers.has('retry-after')
    const now = this.now()
    const after = response.headers.get('retry-after')?.trim()
    const headerAt = after
      ? /^\d+(?:\.\d+)?$/.test(after)
        ? now + Number(after) * 1000
        : Date.parse(after)
      : NaN
    const reset = response.headers.get('x-ratelimit-reset')
    const resetAt =
      response.headers.get('x-ratelimit-remaining') === '0' && reset
        ? Number(reset) * 1000
        : NaN
    budget.serverRetryAt = Math.max(
      now,
      Number.isFinite(headerAt) ? headerAt : now,
      Number.isFinite(resetAt) ? resetAt : now
    )
  }

  private declineRetry(
    budget: RequestBudget,
    reason: string,
    retryAt: number
  ): false {
    if (!budget.failure) {
      budget.failure = new GitHubRequestError(
        budget.id,
        budget.status,
        reason,
        retryAt,
        diagnostics(budget)
      )
      this.dependencies.warn?.(budget.failure.message)
      budget.controller.abort(budget.failure)
    }
    return false
  }

  private async retryLimit(
    kind: LimitKind,
    after: number,
    options: LimitOptions,
    count: number
  ): Promise<boolean> {
    const signal = options.request.signal
    const budget = signal ? this.budgets.get(signal) : undefined
    if (!budget) return false
    budget.kind = kind
    const now = this.now()
    const sdkWait = after * 1000
    const wait = Math.max(sdkWait, (budget.serverRetryAt ?? now) - now, 0)
    budget.waitMs = Number.isFinite(wait) ? wait : undefined
    const retryAt = now + wait
    budget.retryAt = retryAt
    if (!Number.isFinite(wait))
      return this.declineRetry(
        budget,
        'invalid server retry time',
        budget.deadline
      )
    if (
      budget.retries >= (this.dependencies.retries ?? 2) ||
      count >= (this.dependencies.retries ?? 2)
    ) {
      return this.declineRetry(budget, 'rate-limit retries exhausted', retryAt)
    }
    const spent = Math.max(now - budget.startedAt, budget.scheduledWaitMs)
    if (
      signal?.aborted ||
      spent + wait >= budget.budgetMs ||
      retryAt >= budget.deadline
    ) {
      return this.declineRetry(
        budget,
        'server retry time exceeds remaining rate-limit wait budget',
        retryAt
      )
    }
    budget.retries++
    budget.scheduledWaitMs += wait
    this.dependencies.warn?.(
      `GitHub metadata retry for ${budget.id} (HTTP ${budget.status ?? 'unknown'}); retry at ${new Date(retryAt).toISOString()}; ${diagnostics(budget)}`
    )
    // Primary throttling uses reset, not Retry-After; wait any missing portion before SDK scheduling.
    if (wait > sdkWait) {
      try {
        await delay(wait - sdkWait, undefined, {
          signal: budget.controller.signal
        })
      } catch {
        return false
      }
    }
    return !budget.controller.signal.aborted
  }

  supports(project: Project): boolean {
    return !!project.github_id
  }

  async enrich(project: Project, now: Date): Promise<Project> {
    const id = project.github_id
    if (!id) return project
    repositoryParameters(id)
    const key = `${id.toLowerCase()}:${now.toISOString().slice(0, 10)}`
    let pending = this.cache.get(key)
    if (!pending) {
      pending = this.collect(id, now)
      this.cache.set(key, pending)
    }
    let repository: RepositoryDto
    try {
      repository = await pending
    } catch (error: unknown) {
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
      const reason =
        error instanceof GitHubBlockedError
          ? `blocked: ${error.reason}`
          : 'not_found'
      this.dependencies.warn?.(
        `GitHub repository unavailable to current credentials: ${id} (${reason})`
      )
      return unavailable
    }
    return this.merge(project, repository, now)
  }

  private async request<T>(
    id: string,
    route: string,
    parameters: Record<string, unknown>,
    schema: z.ZodType<T>,
    context = 'metadata'
  ): Promise<ApiResponse<T>> {
    const controller = new AbortController()
    const startedAt = this.now()
    const budgetMs =
      this.dependencies.rateLimitBudgetMs ?? DEFAULT_RATE_LIMIT_BUDGET_MS
    const budget: RequestBudget = {
      id,
      operation: `${route} (${context})`,
      controller,
      startedAt,
      budgetMs,
      deadline: startedAt + budgetMs,
      retries: 0,
      attempts: 0,
      scheduledWaitMs: 0,
      kind: 'unknown',
      quota: {},
      rateLimitHeaders: false
    }
    this.budgets.set(controller.signal, budget)
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          this.declineRetry(
            budget,
            'rate-limit wait budget exhausted',
            budget.retryAt ?? budget.deadline
          )
          reject(budget.failure)
        },
        Math.max(0, budgetMs)
      )
    })
    let response
    try {
      response = await Promise.race([
        this.client.request(route, {
          ...parameters,
          request: { signal: controller.signal }
        }),
        expired
      ])
    } catch (error: unknown) {
      if (budget.failure) throw budget.failure
      if (route === 'GET /repos/{owner}/{repo}' && !budget.rateLimitHeaders) {
        if (restRepositoryNotFoundSchema.safeParse(error).success)
          throw new GitHubNotFoundError()
        const blocked = repositoryBlockedSchema.safeParse(error)
        if (blocked.success)
          throw new GitHubBlockedError(blocked.data.response.data.block.reason)
      }
      const exception = graphqlExceptionSchema.safeParse(error)
      if (
        route === 'POST /graphql' &&
        budget.status === 200 &&
        exception.success
      ) {
        if (
          repositoryNotFoundSchema.safeParse(exception.data.response.data)
            .success
        )
          throw new GitHubNotFoundError()
        if (hasResourceFault(exception.data.response.data))
          throw new GraphQLResourceError(id)
      }
      const status =
        errorStatusSchema.safeParse(error).data?.status ?? budget.status
      const serverError = serverResponseErrorSchema.safeParse(error)
      if (serverError.success)
        throw new GitHubServerError(budget, serverError.data.status)
      if (status === 429) {
        throw new GitHubRequestError(
          id,
          status,
          'rate limit not identified by SDK throttling; no safe retry scheduled',
          budget.serverRetryAt ?? this.now(),
          diagnostics(budget)
        )
      }
      throw new GitHubRequestError(
        id,
        status,
        status === 403
          ? 'forbidden'
          : status === 200
            ? 'SDK response handling failed'
            : status === undefined
              ? 'network/SDK failure'
              : undefined,
        undefined,
        `${diagnostics(budget)}, phase=sdk`
      )
    } finally {
      clearTimeout(timer)
      this.budgets.delete(controller.signal)
    }
    // SDK response types do not validate remote JSON.
    const raw: unknown = response.data
    if (route === 'POST /graphql' && response.status === 200) {
      if (repositoryNotFoundSchema.safeParse(raw).success)
        throw new GitHubNotFoundError()
      if (hasResourceFault(raw)) throw new GraphQLResourceError(id)
    }
    if (response.status === 204 && context === 'contributor') {
      const empty = schema.safeParse([])
      if (empty.success) return { data: empty.data, status: response.status }
    }
    const parsed = schema.safeParse(raw)
    if (!parsed.success) {
      throw new Error(
        `Invalid GitHub ${context} response for ${id} (HTTP ${response.status}); ${schemaDiagnostics(raw, parsed.error, true)}; ${diagnostics(budget)}`
      )
    }
    const link = response.headers.link
    if (link !== undefined && typeof link !== 'string')
      throw new Error(
        `Invalid GitHub pagination for ${id}; ${diagnostics(budget)}`
      )
    return { data: parsed.data, link, status: response.status }
  }

  private async collect(id: string, now: Date): Promise<RepositoryDto> {
    const parameters = repositoryParameters(id)
    const since = new Date(now.getTime() - 90 * 86_400_000).toISOString()
    const result = this.authenticated
      ? await this.collectAuthenticated(id, parameters, since)
      : await this.collectRest(id, parameters, since)
    const canonical = repositoryParameters(result.nameWithOwner ?? id)
    // The actual file URL is evidence only; retain the detector's raw license value.
    const evidence = await this.collectLicense(id, canonical)
    if (validUrl(evidence)) result.licenseUrl = evidence
    result.contributors = await this.collectContributors(id, canonical)
    return result
  }

  private async collectAuthenticated(
    id: string,
    parameters: { owner: string; repo: string },
    since: string
  ): Promise<RepositoryDto> {
    try {
      return normalizeGraphql(
        (
          await this.request(
            id,
            'POST /graphql',
            {
              query,
              variables: { ...parameters, since }
            },
            graphqlSchema
          )
        ).data
      )
    } catch (error: unknown) {
      if (
        !(error instanceof GraphQLResourceError) &&
        !(error instanceof GitHubServerError)
      )
        throw error
      const reason =
        error instanceof GraphQLResourceError
          ? 'resource-limit'
          : `server-error HTTP ${error.status}, attempts=${error.attempts}`
      this.dependencies.warn?.(
        `GitHub query recovery for ${id}: ${reason}; collecting reduced core query and REST heavy sections`
      )
      return this.collectReduced(id, parameters, since)
    }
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
        {
          query: coreQuery,
          variables: parameters
        },
        coreGraphqlSchema,
        'core metadata'
      )
    ).data.data.repository
    const canonical = repositoryParameters(r.nameWithOwner ?? id)
    const releases = await this.collectReleases(id, canonical)
    const target = r.defaultBranchRef?.target
    let defaultBranchRef: z.infer<
      typeof graphqlSchema
    >['data']['repository']['defaultBranchRef'] = null
    if (target) {
      const all = await this.collectCommits(id, canonical)
      const recent = await this.collectCommits(id, { ...canonical, since })
      defaultBranchRef = {
        target: {
          committedDate: target.committedDate,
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
            totalCount: r.releases.totalCount,
            nodes: releases.nodes,
            pageInfo: { hasNextPage: releases.hasNextPage }
          }
        }
      }
    })
  }

  private async collectLicense(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<string | null | undefined> {
    try {
      return (
        await this.request(
          id,
          'GET /repos/{owner}/{repo}/license',
          parameters,
          licenseSchema,
          'license'
        )
      ).data.html_url
    } catch (error: unknown) {
      if (error instanceof GitHubRequestError && error.status === 404)
        return undefined
      throw error
    }
  }

  private async collectRest(
    id: string,
    parameters: Record<string, unknown>,
    since: string
  ): Promise<RepositoryDto> {
    // shortcut: unauthenticated aliases need canonical IDs; add validated same-origin redirects if required.
    const r = (
      await this.request(
        id,
        'GET /repos/{owner}/{repo}',
        parameters,
        restRepositorySchema
      )
    ).data
    const canonical = repositoryParameters(r.full_name ?? id)
    const releases = await this.collectReleases(id, canonical)
    const all = await this.collectCommits(id, canonical)
    const recent = await this.collectCommits(id, { ...canonical, since })
    return {
      name: r.name,
      nameWithOwner: r.full_name,
      description: r.description,
      homepage: r.homepage,
      createdAt: r.created_at,
      pushedAt: r.pushed_at,
      archived: r.archived,
      license: r.license?.spdx_id,
      stars: r.stargazers_count,
      forks: r.forks_count,
      watchers: r.subscribers_count,
      commit: {
        total: all.total,
        recent: recent.total,
        date: recent.date ?? all.date
      },
      releases
    }
  }

  private async collectReleases(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<RepositoryDto['releases']> {
    const releases = await this.request(
      id,
      'GET /repos/{owner}/{repo}/releases',
      {
        ...parameters,
        per_page: 100
      },
      restReleasesSchema,
      'releases'
    )
    return {
      hasNextPage: releases.link?.includes('rel="next"') ?? false,
      nodes: releases.data.map((release) =>
        release === null
          ? null
          : {
              publishedAt: release.published_at,
              tagName: release.tag_name,
              isDraft: release.draft,
              isPrerelease: release.prerelease,
              releaseAssets:
                release.assets == null
                  ? null
                  : {
                      nodes: release.assets.map((asset) =>
                        asset === null
                          ? null
                          : { downloadCount: asset.download_count }
                      )
                    }
            }
      )
    }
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
    const last = response.link?.match(/[?&]page=(\d+)>; rel="last"/)
    const total = last ? Number(last[1]) : response.data.length
    if (!Number.isSafeInteger(total))
      throw new Error(`Invalid GitHub commit count for ${id}`)
    return { total, date: response.data[0]?.commit?.committer?.date }
  }

  private async collectContributors(
    id: string,
    parameters: Record<string, unknown>
  ): Promise<number> {
    let total = 0
    for (let page = 1; ; page++) {
      const response = await this.request(
        id,
        'GET /repos/{owner}/{repo}/contributors',
        { ...parameters, per_page: 100, page, anon: 'true' },
        contributorsSchema,
        'contributor'
      )
      total += response.data.length
      if (!response.link?.includes('rel="next"')) return total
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
    this.mergeReleases(p, r, now)
    return p
  }

  private mergeReleases(p: Project, r: RepositoryDto, now: Date): void {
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
    const metadata = (p.metadata ??= {})
    if (downloads.status === 'incomplete') {
      metadata.github_release_downloads_incomplete = true
      this.dependencies.warn?.(
        `GitHub release asset count incomplete: ${p.github_id}`
      )
      return
    }
    delete metadata.github_release_downloads_incomplete
    p.github_release_downloads = downloads.total
    if (downloads.monthly !== undefined) monthly(p, 'github', downloads.monthly)
  }

  private releaseDownloads(r: RepositoryDto, now: Date): ReleaseDownloads {
    const { nodes, hasNextPage, totalCount } = r.releases
    // shortcut: latest 100 releases/assets, preserve prior aggregate when pagination says incomplete.
    if (
      !nodes ||
      hasNextPage ||
      (totalCount !== undefined && totalCount > nodes.length)
    )
      return { status: 'incomplete' }
    let total = 0
    let first: string | undefined
    for (const release of nodes) {
      if (
        !release ||
        !release.releaseAssets?.nodes ||
        release.releaseAssets.pageInfo?.hasNextPage
      )
        return { status: 'incomplete' }
      if (release.publishedAt && (!first || release.publishedAt < first))
        first = release.publishedAt
      for (const asset of release.releaseAssets.nodes) {
        if (asset?.downloadCount == null) return { status: 'incomplete' }
        total += asset.downloadCount
      }
    }
    const months = monthsSince(first, now)
    return {
      status: 'complete',
      total,
      ...(months ? { monthly: Math.floor(total / months) } : {})
    }
  }
}
