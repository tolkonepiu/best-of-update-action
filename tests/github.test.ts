import assert from 'node:assert/strict'
import { createHook } from 'node:async_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { GitHubProvider, githubDefinition } from '../src/providers/github.ts'
import { hasResourceFault } from '../src/providers/github-schemas.ts'
import { createProviderContext } from '../src/providers/index.ts'
import { monthly } from '../src/metadata.ts'
import { normalizeLicense, renderLicense } from '../src/licenses.ts'
import { calculateProjectRank } from '../src/projects.ts'
import type { Dependencies } from '../src/http.ts'
import type { Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
const project: Project = { name: 'repo', github_id: 'owner/repo' }
const resourceEnvelope = {
  errors: [{ message: 'Resource limits for this query exceeded.' }]
}
const blockedEnvelope = {
  message: 'Repository access blocked',
  block: { reason: 'dmca' }
}
const overflow =
  'The history or contributor list is too large to list contributors for this repository via the API.'
const committedDate = '2026-11-25T00:00:00Z'
function repository(extra: Record<string, unknown> = {}) {
  return {
    name: 'repo',
    nameWithOwner: 'owner/repo',
    description: 'Repository description',
    homepageUrl: 'https://example.org',
    createdAt: '2025-12-03T00:00:00Z',
    pushedAt: '2026-12-01T00:00:00Z',
    licenseInfo: { spdxId: 'MIT' },
    isArchived: false,
    stargazers: { totalCount: 64 },
    forks: { totalCount: 8 },
    watchers: { totalCount: 4 },
    openIssues: { totalCount: 0 },
    closedIssues: { totalCount: 32 },
    pullRequests: { totalCount: 7 },
    defaultBranchRef: {
      target: {
        committedDate,
        history: { totalCount: 80 },
        recent: { totalCount: 16 }
      }
    },
    releases: {
      totalCount: 2,
      pageInfo: { hasNextPage: false },
      nodes: [90, 30].map((downloadCount, index) => ({
        publishedAt: index ? '2026-08-03T00:00:00Z' : '2026-09-03T00:00:00Z',
        tagName: index ? 'v1.0.0' : 'v2.0.0',
        isDraft: false,
        isPrerelease: false,
        releaseAssets: {
          nodes: [{ downloadCount }],
          pageInfo: { hasNextPage: false }
        }
      }))
    },
    ...extra
  }
}
const restReleases = [1, 2].map((id) => ({
  id,
  published_at: id === 1 ? '2026-09-03T00:00:00Z' : '2026-08-03T00:00:00Z',
  tag_name: id === 1 ? 'v2.0.0' : 'v1.0.0',
  draft: false,
  prerelease: false,
  assets: [{ download_count: 999999 }]
}))
function link(path: string, page: number, relation = 'next') {
  return {
    link: `<https://api.github.com${path}?page=${page}>; rel="${relation}"`
  }
}
type Handler = (
  url: URL,
  init: RequestInit | undefined
) => Response | undefined | Promise<Response | undefined>
function fixture(
  options: {
    repo?: ReturnType<typeof repository>
    calls?: string[]
    handle?: Handler
  } = {}
): typeof fetch {
  const repo = options.repo ?? repository()
  return async (input, init) => {
    init?.signal?.throwIfAborted()
    assert.equal(init?.redirect, 'error')
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://api.github.com')
    options.calls?.push(`${url.pathname}${url.search}`)
    const override = await options.handle?.(url, init)
    if (override) return override
    if (url.pathname === '/graphql') {
      const body = JSON.parse(String(init?.body)) as {
        query: string
        variables: { since?: string }
      }
      const core = !body.query.includes('history')
      if (!core) assert.match(body.variables.since!, /^2026-09/)
      return Response.json({
        data: {
          repository: core
            ? {
                ...repo,
                defaultBranchRef:
                  repo.defaultBranchRef === null
                    ? null
                    : { target: { committedDate } },
                releases: { totalCount: repo.releases.totalCount }
              }
            : repo
        }
      })
    }
    if (url.pathname.endsWith('/license'))
      return Response.json({
        html_url: 'https://github.com/owner/repo/blob/main/COPYING'
      })
    if (url.pathname.endsWith('/contributors')) {
      assert.equal(url.searchParams.get('per_page'), '1')
      assert.equal(url.searchParams.get('anon'), 'true')
      return Response.json([{}], { headers: link(url.pathname, 2, 'last') })
    }
    if (url.pathname.endsWith('/commits')) {
      assert.equal(url.searchParams.get('per_page'), '1')
      return Response.json(
        [{ commit: { committer: { date: committedDate } } }],
        {
          headers: link(
            url.pathname,
            url.searchParams.has('since') ? 16 : 80,
            'last'
          )
        }
      )
    }
    if (url.pathname.endsWith('/releases')) return Response.json(restReleases)
    if (url.pathname.endsWith('/assets'))
      return Response.json([
        { download_count: url.pathname.includes('/1/') ? 90 : 30 }
      ])
    throw new Error(`Unexpected fixture request ${url.pathname}`)
  }
}
function provider(deps: Dependencies = {}) {
  return new GitHubProvider('private-token', { retries: 0, ...deps })
}
function full(init?: RequestInit): boolean {
  return String(init?.body).includes('history')
}
function recovering(options: Parameters<typeof fixture>[0] = {}): typeof fetch {
  return fixture({
    ...options,
    handle: async (url, init) => {
      if (url.pathname === '/graphql' && full(init))
        return Response.json(resourceEnvelope)
      return options.handle?.(url, init)
    }
  })
}

test('authenticated full query preserves maxima, zeros, licenses, rank inputs and per-repo caching without mutating callers', async () => {
  const calls: string[] = []
  const source = provider({ fetch: fixture({ calls }) })
  const input: Project = {
    ...project,
    star_count: 100,
    license: 'Apache-2.0',
    monthly_downloads: 10
  }
  const original = structuredClone(input)
  const result = await source.enrich(input, now)
  assert.equal(result.star_count, 100)
  assert.equal(result.license, 'Apache-2.0')
  assert.equal(result.commit_count, 80)
  assert.equal(result.recent_commit_count, 16)
  assert.equal(result.open_issue_count, 0)
  assert.equal(result.contributor_count, 2)
  assert.equal(result.monthly_downloads, 40)
  assert.equal(result.github_release_downloads, 120)
  assert.equal(result.latest_stable_release_number, '2.0.0')
  assert.equal((await source.enrich(result, now)).monthly_downloads, 40)
  assert.equal(
    (
      await source.enrich(
        { ...project, name: 'other', github_id: 'OWNER/REPO' },
        now
      )
    ).license,
    'MIT'
  )
  assert.equal(calls.length, 3)
  assert.deepEqual(input, original)
})

test('token is required only when GitHub enrichment is selected; no unauthenticated fallback', async () => {
  let calls = 0
  const source = new GitHubProvider('', {
    fetch: async () => {
      calls++
      throw new Error('must not fetch')
    }
  })
  const manual = { name: 'manual' }
  assert.equal(await source.enrich(manual, now), manual)
  await assert.rejects(source.enrich(project, now), /requires a token/)
  assert.equal(calls, 0)
  assert.ok(createProviderContext('', {}, now))
})

test('actual license file evidence is cached, explicit URLs win, NOASSERTION remains unknown', async () => {
  const calls: string[] = []
  const source = provider({
    fetch: fixture({
      repo: repository({ licenseInfo: { spdxId: 'NOASSERTION' } }),
      calls
    })
  })
  const result = await source.enrich(project, now)
  assert.equal(
    normalizeLicense(result.license, result.license_url).status,
    'unknown'
  )
  assert.match(renderLicense(result), /COPYING/)
  assert.doesNotMatch(renderLicense(result), /Unlicensed/)
  const explicit = await source.enrich(
    {
      ...project,
      license: 'Apache-2.0',
      license_url: 'https://example.org/custom'
    },
    now
  )
  assert.equal(explicit.license_url, 'https://example.org/custom')
  assert.equal(explicit.license, 'Apache-2.0')
  assert.equal(calls.length, 3)
})

test('optional license 404 never quarantines a repository', async () => {
  const result = await provider({
    fetch: fixture({
      handle: (url) =>
        url.pathname.endsWith('/license')
          ? Response.json({ message: 'Not Found' }, { status: 404 })
          : undefined
    })
  }).enrich(project, now)
  assert.equal(result.license_url, undefined)
  assert.equal(result.metadata?.github_unavailable, undefined)
  assert.equal(result.commit_count, 80)
})

for (const status of [401, 403, 404, 429, 451]) {
  test(`HTTP ${status} is fatal without domain evidence or token/body leakage`, async () => {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async () => {
          calls++
          return Response.json({ message: 'secret-body' }, { status })
        }
      }).enrich(project, now),
      (error) => {
        assert.match(String(error), new RegExp(`HTTP ${status}`))
        assert.doesNotMatch(String(error), /private-token|secret-body/)
        return true
      }
    )
    assert.equal(calls, 1)
  })
}

test('blank, partial, malformed and unknown mixed GraphQL envelopes fail closed with no followups', async () => {
  for (const body of [
    null,
    [],
    {},
    { data: { repository: null } },
    { data: { repository: {} } },
    {
      data: { repository: repository() },
      errors: [{ message: 'secret-unrecognized' }]
    },
    { errors: [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }, { type: 'RATE_LIMITED' }] },
    {
      errors: [
        { message: 'Resource limits for this query exceeded' },
        { type: 'FORBIDDEN' }
      ]
    },
    {
      errors: [
        { type: 'MAX_NODE_LIMIT_EXCEEDED' },
        { message: 'secret-unrecognized' }
      ]
    }
  ]) {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async () => {
          calls++
          return Response.json(body)
        }
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls, 1)
  }
})

test('selected remote numeric, dates, nested objects and arrays stay strict', async () => {
  for (const extra of [
    { watchers: { totalCount: '2' } },
    { createdAt: '{}' },
    { pushedAt: 'bad' },
    { openIssues: {} },
    { releases: null },
    { releases: {} },
    { releases: { totalCount: -1, nodes: [] } },
    { releases: { totalCount: 0, nodes: {} } },
    { defaultBranchRef: undefined },
    { licenseInfo: undefined },
    { licenseInfo: { spdxId: {} } },
    { description: {} },
    { homepageUrl: {} },
    { releases: { totalCount: 1, nodes: [{ isDraft: 'false' }] } },
    { defaultBranchRef: { target: {} } },
    { defaultBranchRef: { target: { history: { totalCount: 1 } } } }
  ])
    await assert.rejects(
      provider({ fetch: fixture({ repo: repository(extra) }) }).enrich(
        project,
        now
      ),
      /Invalid GitHub/
    )
})

test('null assets, missing metrics and nullable branches are unknown, never fabricated zero', async () => {
  for (const releases of [
    { totalCount: 0, nodes: null },
    { totalCount: 1, nodes: [null] },
    { totalCount: 1, nodes: [{ releaseAssets: { nodes: [null] } }] },
    { totalCount: 1, nodes: [{ releaseAssets: { nodes: [{}] } }] }
  ]) {
    const result = await provider({
      fetch: fixture({ repo: repository({ defaultBranchRef: null, releases }) })
    }).enrich(
      { ...project, monthly_downloads: 12, github_release_downloads: 40 },
      now
    )
    assert.equal(result.commit_count, undefined)
    assert.equal(result.monthly_downloads, 12)
    assert.equal(result.github_release_downloads, 40)
    assert.equal(result.metadata?.github_release_downloads_incomplete, true)
  }
})

test('empty releases prove a real zero and complete results clear only owned stale markers', async () => {
  const result = await provider({
    fetch: fixture({
      repo: repository({
        releases: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } }
      })
    })
  }).enrich(
    {
      ...project,
      metadata: {
        github_release_downloads_incomplete: true,
        stale_fields: [
          'monthly_downloads',
          'github_release_downloads',
          'other'
        ],
        stale_reason: 'other evidence'
      }
    },
    now
  )
  assert.equal(result.github_release_downloads, 0)
  assert.equal(result.metadata?.github_release_downloads_incomplete, undefined)
  assert.deepEqual(result.metadata?.stale_fields, ['other'])
  const complete = await provider({ fetch: fixture() }).enrich(
    {
      ...project,
      metadata: {
        github_release_downloads_incomplete: true,
        stale_fields: ['monthly_downloads', 'github_release_downloads'],
        stale_reason: 'old'
      }
    },
    now
  )
  assert.equal(complete.metadata?.stale_fields, undefined)
  assert.equal(complete.metadata?.stale_reason, undefined)
})

test('canonical identities route every full/reduced followup without mutating the YAML identity or rank', async () => {
  for (const reduced of [false, true]) {
    const calls: string[] = []
    const repo = repository({ nameWithOwner: 'canonical/Repo' })
    const result = await provider({
      fetch: (reduced ? recovering : fixture)({ repo, calls })
    }).enrich(project, now)
    assert.equal(result.github_id, 'owner/repo')
    assert.equal(result.updated_github_id, 'canonical/Repo')
    assert.equal(result.github_url, 'https://github.com/owner/repo')
    assert.ok(
      calls
        .filter((call) => !call.startsWith('/graphql'))
        .every((call) => call.startsWith('/repos/canonical/Repo/'))
    )
    assert.equal(result.commit_count, 80)
    assert.equal(result.monthly_downloads, 30)
  }
  for (const id of [
    'https://evil.org/a',
    'owner/../bad',
    'owner/repo/extra',
    'owner/a?secret'
  ]) {
    const calls: string[] = []
    await assert.rejects(
      provider({
        fetch: fixture({ repo: repository({ nameWithOwner: id }), calls })
      }).enrich(project, now),
      /Invalid GitHub repository ID/
    )
    assert.equal(calls.length, 1)
  }
  assert.equal(
    (
      await provider({
        fetch: fixture({ repo: repository({ nameWithOwner: null }) })
      }).enrich(project, now)
    ).updated_github_id,
    undefined
  )
})

test('resource recovery returns exactly the same fresh metrics/rank as the full query', async () => {
  const calls: string[] = []
  const source = { ...project, monthly_downloads: 10 }
  const complete = await provider({ fetch: fixture() }).enrich(source, now)
  const recovered = await provider({ fetch: recovering({ calls }) }).enrich(
    source,
    now
  )
  assert.deepEqual(recovered, complete)
  assert.equal(
    calculateProjectRank(recovered, now),
    calculateProjectRank(complete, now)
  )
  assert.equal(calls.filter((call) => call.startsWith('/graphql')).length, 2)
  assert.equal(
    calls.filter((call) => call.endsWith('/assets?per_page=100&page=1')).length,
    2
  )
})

test('resource classifier accepts only verified codes or exact normalized resource messages', () => {
  for (const errors of [
    [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }],
    [{ type: 'RESOURCE_LIMITS_EXCEEDED' }],
    [{ message: ' Resource limits for this query exceeded! ' }]
  ])
    assert.equal(hasResourceFault({ errors }), true)
  for (const errors of [
    [],
    [{ type: 'RATE_LIMITED' }],
    [{ type: 'FORBIDDEN' }],
    [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }, { type: 'UNKNOWN' }],
    [{ message: 'Resource limits for this query exceeded and secret' }]
  ])
    assert.equal(hasResourceFault({ errors }), false)
})

test('reduced queries skip commit routes for null branches; malformed core or later REST failures never merge partial data', async () => {
  const calls: string[] = []
  const result = await provider({
    fetch: recovering({ repo: repository({ defaultBranchRef: null }), calls })
  }).enrich(project, now)
  assert.equal(result.commit_count, undefined)
  assert.ok(!calls.some((call) => call.includes('/commits')))
  for (const target of ['core', 'releases', 'assets', 'commits']) {
    const input = { ...project, star_count: 999 }
    const before = structuredClone(input)
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) => {
            if (target === 'core' && url.pathname === '/graphql')
              return Response.json({ data: { repository: {} } })
            if (url.pathname.endsWith(`/${target}`))
              return Response.json({}, { status: 502 })
            return undefined
          }
        })
      }).enrich(input, now),
      /GitHub/
    )
    assert.deepEqual(input, before)
  }
})

test('more than 100 releases and more than 100 assets are fully collected from dedicated canonical routes', async () => {
  for (const reduced of [false, true]) {
    const calls: string[] = []
    const repo = repository({ nameWithOwner: 'canonical/repo' })
    repo.releases.pageInfo.hasNextPage = true
    repo.releases.totalCount = 101
    const fetch = (reduced ? recovering : fixture)({
      repo,
      calls,
      handle: (url) => {
        if (url.pathname.endsWith('/releases')) {
          const page = Number(url.searchParams.get('page'))
          return Response.json(
            Array.from({ length: page === 1 ? 100 : 1 }, (_, index) => ({
              id: (page - 1) * 100 + index + 1,
              published_at: page === 2 ? '2025-12-03' : '2026-09-03',
              tag_name: 'v3.0.0',
              assets: [{ download_count: 999999 }]
            })),
            { headers: page === 1 ? link(url.pathname, 2) : {} }
          )
        }
        if (url.pathname.endsWith('/assets')) {
          const first = url.pathname.includes('/releases/1/')
          const page = Number(url.searchParams.get('page'))
          return Response.json(
            Array.from({ length: first && page === 1 ? 100 : 1 }, () => ({
              download_count: 1
            })),
            { headers: first && page === 1 ? link(url.pathname, 2) : {} }
          )
        }
        return undefined
      }
    })
    const result = await provider({ fetch }).enrich(project, now)
    assert.equal(result.release_count, 101)
    assert.equal(result.github_release_downloads, 201)
    assert.equal(result.monthly_downloads, 16)
    assert.equal(
      result.metadata?.github_release_downloads_incomplete,
      undefined
    )
    assert.equal(calls.filter((call) => call.includes('/assets?')).length, 102)
    assert.ok(
      calls
        .filter((call) => !call.startsWith('/graphql'))
        .every((call) => call.startsWith('/repos/canonical/repo/'))
    )
  }
})

test('asset connection truncation alone switches full GraphQL to complete dedicated REST assets', async () => {
  const repo = repository()
  repo.releases.nodes[0].releaseAssets.pageInfo.hasNextPage = true
  const calls: string[] = []
  const result = await provider({ fetch: fixture({ repo, calls }) }).enrich(
    project,
    now
  )
  assert.equal(result.github_release_downloads, 120)
  assert.equal(calls.filter((call) => call.includes('/assets?')).length, 2)
})

test('malformed/nonadvancing/foreign pagination and malformed or failing later pages fail closed', async () => {
  for (const next of [
    1,
    0,
    Number.MAX_SAFE_INTEGER + 1,
    'NaN',
    'https://evil.org/secret'
  ]) {
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) => {
            if (!url.pathname.endsWith('/releases')) return undefined
            return Response.json([], {
              headers:
                typeof next === 'string' && next.startsWith('http')
                  ? { link: `<${next}?page=2>; rel="next"` }
                  : link(url.pathname, Number(next))
            })
          }
        })
      }).enrich(project, now),
      /Invalid GitHub pagination/
    )
  }
  for (const later of [
    Response.json([{ id: 0 }]),
    Response.json({}),
    Response.json({}, { status: 502 })
  ]) {
    const input = { ...project, monthly_downloads: 30 }
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) => {
            if (!url.pathname.endsWith('/releases')) return undefined
            return url.searchParams.get('page') === '1'
              ? Response.json([], { headers: link(url.pathname, 2) })
              : later
          }
        })
      }).enrich(input, now),
      /GitHub/
    )
    assert.deepEqual(input, { ...project, monthly_downloads: 30 })
  }
  for (const status of [200, 502]) {
    const input = { ...project, monthly_downloads: 30 }
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) => {
            if (!url.pathname.endsWith('/assets')) return undefined
            return url.searchParams.get('page') === '1'
              ? Response.json([{ download_count: 7 }], {
                  headers: link(url.pathname, 2)
                })
              : Response.json({}, { status })
          }
        })
      }).enrich(input, now),
      /GitHub/
    )
    assert.deepEqual(input, { ...project, monthly_downloads: 30 })
  }
  await assert.rejects(
    provider({
      fetch: recovering({
        handle: (url) =>
          url.pathname.endsWith('/assets')
            ? Response.json([], { headers: link(url.pathname, 2, 'last') })
            : undefined
      })
    }).enrich(project, now),
    /Invalid GitHub pagination: missing next page/
  )
  await assert.rejects(
    provider({
      fetch: recovering({
        handle: (url) =>
          url.pathname.endsWith('/assets')
            ? Response.json({}, { status: 502 })
            : undefined
      })
    }).enrich(project, now),
    /GitHub/
  )
})

test('dedicated REST null/missing asset metrics stay unknown; malformed arrays/metrics reject', async () => {
  for (const assets of [[null], [{}], [{ download_count: null }]]) {
    const result = await provider({
      fetch: recovering({
        handle: (url) =>
          url.pathname.endsWith('/assets') ? Response.json(assets) : undefined
      })
    }).enrich({ ...project, github_release_downloads: 99 }, now)
    assert.equal(result.github_release_downloads, 99)
    assert.equal(result.metadata?.github_release_downloads_incomplete, true)
  }
  for (const assets of [
    {},
    ['bad'],
    [{ download_count: '1' }],
    [{ download_count: -1 }]
  ]) {
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) =>
            url.pathname.endsWith('/assets') ? Response.json(assets) : undefined
        })
      }).enrich(project, now),
      /Invalid GitHub release assets/
    )
  }
})

test('contributors use exactly one per_page=1 anon request; last-page count, zero and unknown are distinct', async () => {
  for (const [body, headers, count, status] of [
    [[{}], link('/repos/owner/repo/contributors', 1234, 'last'), 1234, 200],
    [[], {}, 0, 200],
    [undefined, {}, 0, 204],
    [[{}], {}, 1, 200],
    [[{}], link('/repos/owner/repo/contributors', 2), undefined, 200]
  ] as const) {
    const calls: string[] = []
    const result = await provider({
      fetch: fixture({
        calls,
        handle: (url) =>
          url.pathname.endsWith('/contributors')
            ? status === 204
              ? new Response(null, { status })
              : Response.json(body, { status, headers })
            : undefined
      })
    }).enrich(project, now)
    assert.equal(result.contributor_count, count)
    assert.equal(
      calls.filter((call) => call.includes('/contributors')).length,
      1
    )
  }
})

test('only exact observed contributor-overflow 403 becomes unknown; generic, quota, mixed and malformed remain fatal', async () => {
  const warnings: string[] = []
  const result = await provider({
    warn: (message) => warnings.push(message),
    fetch: fixture({
      handle: (url) =>
        url.pathname.endsWith('/contributors')
          ? Response.json({ message: overflow }, { status: 403 })
          : undefined
    })
  }).enrich(project, now)
  assert.equal(result.contributor_count, undefined)
  assert.equal(result.metadata?.github_unavailable, undefined)
  assert.match(warnings[0], /contributor list too large/)
  for (const [status, body, headers] of [
    [403, { message: 'Forbidden' }, {}],
    [429, { message: overflow }, {}],
    [403, { message: overflow }, { 'retry-after': '0' }],
    [403, { message: overflow }, { 'x-ratelimit-remaining': '0' }],
    [403, { message: overflow, errors: [{ type: 'FORBIDDEN' }] }, {}],
    [403, { message: `${overflow} extra` }, {}]
  ] as const)
    await assert.rejects(
      provider({
        fetch: fixture({
          handle: (url) =>
            url.pathname.endsWith('/contributors')
              ? Response.json(body, { status, headers })
              : undefined
        })
      }).enrich(project, now),
      /GitHub/
    )
  for (const body of [{}, [null], ['bad']])
    await assert.rejects(
      provider({
        fetch: fixture({
          handle: (url) =>
            url.pathname.endsWith('/contributors')
              ? Response.json(body)
              : undefined
        })
      }).enrich(project, now),
      /Invalid GitHub contributor/
    )
})

test('previous source contribution is retained alone; fresh other sources/manual base remain idempotent', async () => {
  const repo = repository({
    releases: { totalCount: 1, nodes: [{ releaseAssets: { nodes: [null] } }] }
  })
  const source = provider({ fetch: fixture({ repo }) })
  const previous: Project = {
    ...project,
    monthly_downloads: 999,
    github_release_downloads: 120,
    metadata: { monthly_download_sources: { github: 30, npm: 969 } }
  }
  const current: Project = {
    ...project,
    monthly_downloads: 15,
    metadata: { monthly_download_sources: { npm: 5 } }
  }
  const result = await source.enrich(current, now, previous)
  assert.equal(result.monthly_downloads, 45)
  assert.equal(result.metadata?.monthly_download_sources?.github, 30)
  monthly(result, 'npm', 7)
  assert.equal(result.monthly_downloads, 47)
  assert.equal(
    (await source.enrich(result, now, previous)).monthly_downloads,
    47
  )
  assert.equal(result.github_release_downloads, 120)
  assert.deepEqual(result.metadata?.stale_fields, [
    'monthly_downloads',
    'github_release_downloads'
  ])
  assert.equal(current.monthly_downloads, 15)
  const manual = await source.enrich(
    { ...current, github_release_downloads: 999 },
    now,
    previous
  )
  assert.equal(manual.github_release_downloads, 999)
})

test('legacy aggregate retention requires explicit current+previous single-source proof and no other ledger keys', async () => {
  const source = provider({
    fetch: fixture({
      repo: repository({ releases: { totalCount: 1, nodes: [null] } })
    })
  })
  const previous = {
    ...project,
    monthly_downloads: 99,
    github_release_downloads: 120
  }
  await assert.rejects(
    source.enrich(project, now, previous),
    /multi-source aggregate has no GitHub contribution/
  )
  const result = await source.enrich(project, now, previous, true)
  assert.equal(result.monthly_downloads, 99)
  assert.equal(result.metadata?.monthly_download_sources?.github, 99)
  const future: Record<string, number> = { futureProvider: 99 }
  await assert.rejects(
    source.enrich(
      project,
      now,
      { ...previous, metadata: { monthly_download_sources: future } },
      true
    ),
    /multi-source/
  )
  const manual = await source.enrich(
    { ...project, monthly_downloads: 7 },
    now,
    previous
  )
  assert.equal(manual.monthly_downloads, 7)
  const context = createProviderContext('', {}, now)
  context.previous = previous
  context.singleDownloadSource = 'github'
  context.github = source
  assert.equal(
    (await githubDefinition.enrich!(project, context)).monthly_downloads,
    99
  )
})

test('exact GraphQL NOT_FOUND is cached as copied unavailable state with no tails; next collector can recover', async () => {
  let calls = 0
  const input = {
    ...project,
    star_count: 7,
    metadata: { github_block_reason: 'dmca' as const, commercial: true }
  }
  const source = provider({
    fetch: async () => {
      calls++
      return Response.json({
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', path: ['repository'] }]
      })
    }
  })
  const result = await source.enrich(input, now)
  assert.equal(result.metadata?.github_unavailable, 'not_found')
  assert.equal(result.metadata?.github_block_reason, undefined)
  assert.equal(result.star_count, 7)
  assert.equal(result.github_url, undefined)
  assert.equal(result.commit_count, undefined)
  await source.enrich(input, now)
  assert.equal(calls, 1)
  assert.equal(input.metadata.github_block_reason, 'dmca')
  const recovered = await provider({ fetch: fixture() }).enrich(result, now)
  assert.equal(recovered.metadata?.github_unavailable, undefined)
  assert.equal(recovered.metadata?.commercial, true)
})

test('ambiguous NOT_FOUND or identical bodies on non-200/auth/tail responses are never domain availability', async () => {
  const valid = { data: { repository: null }, errors: [{ type: 'NOT_FOUND' }] }
  for (const body of [
    { ...valid, data: { repository: repository() } },
    { ...valid, errors: [{ type: 'NOT_FOUND' }, { type: 'FORBIDDEN' }] },
    { ...valid, errors: [{ type: 'NOT_FOUND', path: ['other'] }] },
    { errors: [{ type: 'NOT_FOUND' }] }
  ])
    await assert.rejects(
      provider({ fetch: async () => Response.json(body) }).enrich(project, now),
      /GitHub/
    )
  for (const status of [401, 403, 404, 429])
    await assert.rejects(
      provider({ fetch: async () => Response.json(valid, { status }) }).enrich(
        project,
        now
      ),
      new RegExp(`HTTP ${status}`)
    )
  await assert.rejects(
    provider({
      fetch: fixture({
        handle: (url) =>
          url.pathname.endsWith('/contributors')
            ? Response.json({ message: 'Not Found' }, { status: 404 })
            : undefined
      })
    }).enrich(project, now),
    /HTTP 404/
  )
})

test('authenticated GraphQL 451 needs exactly one independent, no-retry repository proof; safe reasons only', async () => {
  for (const [reason, expected] of [
    ['dmca', 'dmca'],
    ['tos', 'tos'],
    ['legal', 'legal'],
    [undefined, 'legal'],
    ['secret-policy', 'other']
  ]) {
    const calls: string[] = []
    const source = provider({
      fetch: fixture({
        calls,
        handle: (url, init) => {
          assert.ok(
            new Headers(init?.headers)
              .get('authorization')
              ?.includes('private-token')
          )
          assert.ok(
            url.pathname === '/graphql' || url.pathname === '/repos/owner/repo'
          )
          return Response.json(
            {
              message: 'Repository access blocked',
              block: reason === undefined ? {} : { reason }
            },
            { status: 451 }
          )
        }
      })
    })
    const input = { ...project, star_count: 7, archived: false }
    const result = await source.enrich(input, now)
    assert.equal(result.metadata?.github_unavailable, 'blocked')
    assert.equal(result.metadata?.github_block_reason, expected)
    assert.equal(result.star_count, 7)
    assert.equal(result.archived, false)
    assert.equal(result.commit_count, undefined)
    await source.enrich(input, now)
    assert.deepEqual(calls, ['/graphql', '/repos/owner/repo'])
    assert.deepEqual(input, { ...project, star_count: 7, archived: false })
  }
})

test('unproven/mixed/quota GraphQL block candidates never probe; every failed proof stays fatal including 404 and 5xx', async () => {
  for (const [status, body, headers] of [
    [451, {}, {}],
    [451, { message: 'Repository access blocked', block: null }, {}],
    [451, { message: 'Repository access blocked', block: { reason: 7 } }, {}],
    [451, { message: 'Other', block: { reason: 'dmca' } }, {}],
    [403, blockedEnvelope, {}],
    [451, blockedEnvelope, { 'retry-after': '0' }],
    [451, blockedEnvelope, { 'x-ratelimit-remaining': '0' }],
    [451, { ...blockedEnvelope, errors: [{ type: 'RATE_LIMITED' }] }, {}]
  ] as const) {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async () => {
          calls++
          return Response.json(body, { status, headers })
        }
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls, 1)
  }
  for (const [status, body, headers] of [
    [200, {}, {}],
    [404, { message: 'Not Found' }, {}],
    [451, {}, {}],
    [401, {}, {}],
    [500, {}, {}],
    [451, blockedEnvelope, { 'retry-after': '0' }],
    [451, blockedEnvelope, { 'x-ratelimit-remaining': '0' }]
  ] as const) {
    const calls: string[] = []
    await assert.rejects(
      provider({
        retries: 2,
        fetch: fixture({
          calls,
          handle: (url) =>
            url.pathname === '/graphql'
              ? Response.json(blockedEnvelope, { status: 451 })
              : Response.json(body, { status, headers })
        })
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls.length, 2)
  }
  const calls: string[] = []
  await assert.rejects(
    provider({
      fetch: fixture({
        calls,
        handle: (url) =>
          url.pathname.endsWith('/contributors')
            ? Response.json(blockedEnvelope, { status: 451 })
            : undefined
      })
    }).enrich(project, now),
    /HTTP 451/
  )
  assert.equal(calls.length, 3)
})

function rateResponse(
  status = 429,
  secondary = false,
  seconds = 0.01
): Response {
  return Response.json(
    {
      message: secondary
        ? 'You have exceeded a secondary rate limit.'
        : 'API rate limit exceeded'
    },
    {
      status,
      headers: {
        'retry-after': String(seconds),
        'x-ratelimit-remaining': secondary ? '17' : '0',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) - 1)
      }
    }
  )
}

test('SDK primary/secondary and GraphQL RATE_LIMITED retry only after server wait and recover', async () => {
  for (const mode of ['primary403', 'primary429', 'secondary', 'graphql']) {
    const starts: number[] = []
    const warnings: string[] = []
    const result = await provider({
      retries: 1,
      warn: (message) => warnings.push(message),
      fetch: fixture({
        handle: (url) => {
          if (url.pathname !== '/graphql') return undefined
          starts.push(Date.now())
          if (starts.length > 1) return undefined
          return mode === 'graphql'
            ? Response.json(
                { errors: [{ type: 'RATE_LIMITED' }] },
                {
                  headers: {
                    'x-ratelimit-remaining': '0',
                    'x-ratelimit-reset': String(
                      Math.floor(Date.now() / 1000) - 1
                    ),
                    'retry-after': '0.01'
                  }
                }
              )
            : rateResponse(
                mode === 'primary403' || mode === 'secondary' ? 403 : 429,
                mode === 'secondary'
              )
        }
      })
    }).enrich(project, now)
    assert.equal(result.commit_count, 80)
    assert.equal(starts.length, 2)
    assert.ok(starts[1] - starts[0] >= 10)
    assert.equal(warnings.length, 1)
    assert.match(
      warnings[0],
      mode === 'secondary' ? /type=secondary/ : /type=primary/
    )
  }
})

test('longer Retry-After wins over primary reset, both for numeric and HTTP-date headers', async () => {
  for (const date of [false, true]) {
    const starts: number[] = []
    let retryAt = 0
    const result = await provider({
      retries: 1,
      fetch: fixture({
        handle: (url) => {
          if (url.pathname !== '/graphql') return undefined
          starts.push(Date.now())
          if (starts.length > 1) return undefined
          retryAt = date
            ? Math.ceil((Date.now() + 1000) / 1000) * 1000
            : Date.now() + 1100
          return Response.json(
            { message: 'API rate limit exceeded' },
            {
              status: 429,
              headers: {
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) - 1),
                'retry-after': date ? new Date(retryAt).toUTCString() : '1.1'
              }
            }
          )
        }
      })
    }).enrich(project, now)
    assert.equal(result.commit_count, 80)
    assert.ok(starts[1] >= retryAt)
  }
})

test('rate retries never exceed two and long/accumulated server waits fail within each request budget', async () => {
  for (const [retries, seconds, budget, expected] of [
    [0, 0.01, 1000, 1],
    [9, 0.01, 1000, 3],
    [2, 600, 1000, 1]
  ]) {
    let calls = 0
    await assert.rejects(
      provider({
        retries,
        rateLimitBudgetMs: budget,
        fetch: fixture({
          handle: (url) => {
            if (!url.pathname.endsWith('/contributors')) return undefined
            calls++
            return rateResponse(429, true, seconds)
          }
        })
      }).enrich(project, now),
      /retry at.*type=secondary/
    )
    assert.equal(calls, expected)
  }
  let time = Date.now()
  let calls = 0
  const waits: number[] = []
  await assert.rejects(
    provider({
      retries: 2,
      rateLimitBudgetMs: 5000,
      clock: {
        now: () => time,
        random: () => 0,
        sleep: async (ms, signal) => {
          signal?.throwIfAborted()
          waits.push(ms)
          time += ms
        }
      },
      fetch: fixture({
        handle: (url) => {
          if (!url.pathname.endsWith('/contributors')) return undefined
          calls++
          return rateResponse(429, true, 3)
        }
      })
    }).enrich(project, now),
    /exceeds remaining rate-limit wait budget/
  )
  assert.equal(calls, 2)
  assert.deepEqual(waits, [3000])
})

test('generic 403 never retries; unidentified 429 is fatal without quadratic SDK retries', async () => {
  for (const status of [403, 429]) {
    let calls = 0
    await assert.rejects(
      provider({
        retries: 2,
        fetch: async () => {
          calls++
          return Response.json(
            { message: 'secret generic error' },
            {
              status,
              headers: {
                'retry-after': 'secret',
                'x-ratelimit-resource': 'secret'
              }
            }
          )
        }
      }).enrich(project, now),
      (error) => {
        assert.match(String(error), new RegExp(`HTTP ${status}`))
        assert.match(
          String(error),
          status === 403 ? /forbidden/ : /not identified by SDK/
        )
        assert.doesNotMatch(String(error), /secret|private-token/)
        return true
      }
    )
    assert.equal(calls, 1)
  }
})

test('SDK retains nine transient retries and recovery only for observed exhausted 5xx, not network or SDK synthetic 500', async () => {
  const waits: number[] = []
  let time = Date.now()
  let calls = 0
  const result = await new GitHubProvider('private-token', {
    clock: {
      now: () => time,
      random: () => 0,
      sleep: async (ms, signal) => {
        signal?.throwIfAborted()
        waits.push(ms)
        time += ms
      }
    },
    fetch: fixture({
      handle: (url, init) => {
        if (url.pathname === '/graphql' && full(init)) {
          calls++
          return Response.json(
            { message: 'secret server error' },
            { status: 500 }
          )
        }
        return undefined
      }
    })
  }).enrich(project, now)
  assert.equal(result.commit_count, 80)
  assert.equal(calls, 10)
  assert.deepEqual(
    waits,
    [1, 4, 9, 16, 25, 36, 49, 64, 81].map((seconds) => seconds * 1000)
  )
  for (const network of [false, true]) {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async () => {
          calls++
          if (network) throw new Error('secret DNS/TLS error')
          return Response.json({
            errors: [
              {
                message:
                  'Something went wrong while executing your query secret'
              }
            ]
          })
        }
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls, 1)
    const waits: number[] = []
    calls = 0
    await assert.rejects(
      provider({
        retries: 1,
        clock: {
          now: Date.now,
          random: () => 0,
          sleep: async (ms, signal) => {
            signal?.throwIfAborted()
            waits.push(ms)
          }
        },
        fetch: async () => {
          calls++
          if (network) throw new Error('secret DNS/TLS error')
          return Response.json({
            errors: [
              {
                message:
                  'Something went wrong while executing your query secret'
              }
            ]
          })
        }
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls, 2)
    assert.deepEqual(waits, [1000])
  }
  let exhaustedCalls = 0
  await assert.rejects(
    provider({
      fetch: async () => {
        exhaustedCalls++
        return Response.json({}, { status: 502 })
      }
    }).enrich(project, now),
    /HTTP 502/
  )
  assert.equal(exhaustedCalls, 2)
})

test('abort during SDK retry waits settles promptly, clears long timers and never starts later network calls', async () => {
  for (const rate of [true, false]) {
    const controller = new AbortController()
    let calls = 0
    let started!: () => void
    const observed = new Promise<void>((resolve) => {
      started = resolve
    })
    const held = new Set<number>()
    const hook = createHook({
      init(id, type, _trigger, resource) {
        const timer = resource as { _idleTimeout?: number; _repeat?: unknown }
        if (
          type === 'Timeout' &&
          !timer._repeat &&
          (timer._idleTimeout ?? 0) >= 5000
        )
          held.add(id)
      },
      destroy(id) {
        held.delete(id)
      }
    })
    hook.enable()
    try {
      const source = provider({
        retries: 9,
        signal: controller.signal,
        fetch: async () => {
          calls++
          started()
          return rate
            ? rateResponse(429, true, 60)
            : Response.json({}, { status: 503 })
        }
      })
      const pending = assert.rejects(source.enrich(project, now), /cancelled/)
      await observed
      await delay(20)
      const start = Date.now()
      controller.abort(new Error('cancelled'))
      await pending
      assert.ok(Date.now() - start < 200)
      await delay(1100)
      assert.equal(calls, 1)
      assert.equal(held.size, 0)
    } finally {
      hook.disable()
    }
  }
})

test('request deadlines and external cancellation abort actual in-flight transport without recovery/probes', async () => {
  for (const external of [false, true]) {
    const controller = new AbortController()
    let aborted = false
    let calls = 0
    const source = provider({
      signal: controller.signal,
      rateLimitBudgetMs: 100,
      timeoutMs: 1000,
      fetch: async (_input, init) => {
        calls++
        const signal = init?.signal
        assert.ok(signal)
        if (external)
          setTimeout(() => controller.abort(new Error('cancelled')), 10)
        return new Promise((_resolve, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              aborted = true
              reject(signal.reason)
            },
            { once: true }
          )
        )
      }
    })
    await assert.rejects(
      source.enrich(project, now),
      external ? /cancelled/ : /wait budget exhausted/
    )
    assert.equal(aborted, true)
    assert.equal(calls, 1)
  }
})

test('proof cancellation/timeout is fatal and cannot be mistaken for blocked or NOT_FOUND', async () => {
  for (const external of [false, true]) {
    const controller = new AbortController()
    let calls = 0
    await assert.rejects(
      provider({
        signal: controller.signal,
        rateLimitBudgetMs: 100,
        timeoutMs: 1000,
        fetch: async (_input, init) => {
          calls++
          if (calls === 1)
            return Response.json(blockedEnvelope, { status: 451 })
          if (external) controller.abort(new Error('cancelled proof'))
          const signal = init?.signal
          assert.ok(signal)
          signal.throwIfAborted()
          return new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true
            })
          )
        }
      }).enrich(project, now),
      external ? /cancelled proof/ : /wait budget exhausted/
    )
    assert.equal(calls, 2)
  }
})

test('aborted or synthetic block candidates cannot start a proof request', async () => {
  for (const synthetic of [false, true]) {
    const controller = new AbortController()
    let calls = 0
    await assert.rejects(
      provider({
        signal: controller.signal,
        fetch: async () => {
          calls++
          if (synthetic)
            throw Object.assign(new Error('synthetic'), {
              status: 451,
              response: { status: 451, data: blockedEnvelope }
            })
          controller.abort(new Error('cancelled before proof'))
          return Response.json(blockedEnvelope, { status: 451 })
        }
      }).enrich(project, now),
      synthetic ? /GitHub/ : /cancelled before proof/
    )
    assert.equal(calls, 1)
  }
})

test('fatal schema and SDK errors retain bounded operation/status/kinds/request ID without raw values', async () => {
  for (const raw of [
    null,
    [],
    'secret_body',
    { data: { repository: { watchers: { totalCount: 'secret_body' } } } }
  ]) {
    await assert.rejects(
      provider({
        fetch: async () =>
          Response.json(raw, {
            headers: {
              'x-github-request-id': 'ABCD:1234',
              'content-type': 'application/json; secret=secret_header',
              authorization: 'secret_header',
              'set-cookie': 'secret_header'
            }
          })
      }).enrich(project, now),
      (error) => {
        const message = String(error)
        assert.match(message, /Invalid GitHub metadata.*HTTP 200/)
        assert.match(message, /root=(null|array|string|object)/)
        assert.match(message, /operation=POST \/graphql.*attempts=1/)
        assert.match(message, /requestId=ABCD:1234/)
        assert.doesNotMatch(message, /secret_|private-token/)
        return true
      }
    )
  }
  await assert.rejects(
    provider({
      fetch: fixture({
        handle: (url) =>
          url.pathname.endsWith('/contributors')
            ? Response.json(null)
            : undefined
      })
    }).enrich(project, now),
    /root=null.*expected=array actual=null/
  )
})
