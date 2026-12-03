import assert from 'node:assert/strict'
import test from 'node:test'
import { GitHubProvider } from '../src/providers/github.ts'
import { hasResourceFault } from '../src/providers/github-schemas.ts'
import { createProviderContext } from '../src/providers/index.ts'
import { licensePresentation, normalizeLicense } from '../src/licenses.ts'
import { calculateProjectRank } from '../src/projects.ts'
import type { Dependencies } from '../src/http.ts'
import type { Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
const project: Project = { name: 'repo', github_id: 'owner/repo' }
const resourceEnvelope = {
  errors: [{ message: 'Resource limits for this query exceeded.' }]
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
  published_at: id === 1 ? '2026-09-03T00:00:00Z' : '2026-08-03T00:00:00Z',
  tag_name: id === 1 ? 'v2.0.0' : 'v1.0.0',
  draft: false,
  prerelease: false,
  assets: [{ download_count: id === 1 ? 90 : 30 }]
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
      assert.match(
        body.query,
        /packageJson:object\(expression:"HEAD:package\.json"\)\{__typename\}/
      )
      assert.match(
        body.query,
        /pyprojectToml:object\(expression:"HEAD:pyproject\.toml"\)\{__typename\}/
      )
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
  assert.match(licensePresentation(result).url ?? '', /COPYING/)
  assert.equal(licensePresentation(result).label, 'Unknown')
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
    { packageJson: {} },
    { packageJson: { __typename: 1 } },
    { pyprojectToml: 'secret-body' },
    { pyprojectToml: { __typename: 'secret-body' } },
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
  }
})

test('empty releases prove a real zero', async () => {
  const result = await provider({
    fetch: fixture({
      repo: repository({
        releases: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } }
      })
    })
  }).enrich(project, now)
  assert.equal(result.github_release_downloads, 0)
  assert.equal(result.monthly_downloads, undefined)
})

function release(
  publishedAt: string | null,
  counts: number[],
  extra: Record<string, unknown> = {}
) {
  return {
    publishedAt,
    isDraft: false,
    isPrerelease: false,
    releaseAssets: {
      nodes: counts.map((downloadCount) => ({ downloadCount })),
      pageInfo: { hasNextPage: false }
    },
    ...extra
  }
}

test('full and reduced queries average only published non-draft assets in the last six calendar months', async () => {
  const nodes = [
    release('2026-06-02T23:59:59Z', [6000]),
    release('2026-06-03T00:00:00Z', [60]),
    release('2026-09-03T00:00:00Z', [60]),
    release('2026-11-03T00:00:00Z', [60], { isPrerelease: true }),
    release('2026-10-03T00:00:00Z', [600], { isDraft: true }),
    release('2026-12-03T00:00:01Z', [600]),
    release(null, [600])
  ]
  for (const reduced of [false, true]) {
    const repo = repository({
      releases: {
        totalCount: nodes.length,
        nodes,
        pageInfo: { hasNextPage: false }
      }
    })
    const result = await provider({
      fetch: (reduced ? recovering : fixture)({
        repo,
        handle: (url) =>
          url.pathname.endsWith('/releases')
            ? Response.json(
                nodes.map((r) => ({
                  published_at: r.publishedAt,
                  draft: r.isDraft,
                  prerelease: r.isPrerelease,
                  assets: r.releaseAssets.nodes.map((a) => ({
                    download_count: a.downloadCount
                  }))
                }))
              )
            : undefined
      })
    }).enrich(project, now)
    assert.equal(result.github_release_downloads, 7980)
    assert.equal(result.monthly_downloads, 30)
    assert.equal(result.metadata?.monthly_download_sources?.github, 30)
  }
})

test('six-month cutoff clamps month-end to February and includes only exact window boundaries', async () => {
  const monthEnd = new Date('2026-08-31T00:00:00Z')
  const nodes = [
    release('2026-02-27T23:59:59.999Z', [600]),
    release('2026-02-28T00:00:00Z', [60]),
    release('2026-08-31T00:00:00Z', [60]),
    release('2026-08-31T00:00:00.001Z', [600])
  ]
  const repo = repository({
    releases: {
      totalCount: nodes.length,
      nodes,
      pageInfo: { hasNextPage: false }
    }
  })
  const result = await provider({
    fetch: fixture({
      handle: (url) =>
        url.pathname === '/graphql'
          ? Response.json({ data: { repository: repo } })
          : undefined
    })
  }).enrich(project, monthEnd)
  assert.equal(result.github_release_downloads, 1320)
  assert.equal(result.monthly_downloads, 20)
  assert.equal(result.metadata?.monthly_download_sources?.github, 20)
})

test('monthly release downloads distinguish no assets from zero and use the oldest qualifying release', async () => {
  for (const [nodes, expected] of [
    [[], undefined],
    [[release('2026-11-03', [])], undefined],
    [[release('2026-05-03', [600])], undefined],
    [[release('2026-11-03', [0])], 0],
    [[release('2026-12-03', [60])], 60],
    [[release('2026-11-03', [120]), release('2026-09-03', [])], 40]
  ] as const) {
    const source = provider({
      fetch: fixture({
        repo: repository({
          releases: {
            totalCount: nodes.length,
            nodes,
            pageInfo: { hasNextPage: false }
          }
        })
      })
    })
    const result = await source.enrich(project, now)
    assert.equal(result.monthly_downloads, expected)
    assert.equal(result.metadata?.monthly_download_sources?.github, expected)
    assert.equal((await source.enrich(result, now)).monthly_downloads, expected)
  }
})

test('unknown monthly downloads remove stale GitHub contributions without mutating other sources or manual totals', async () => {
  for (const incomplete of [false, true]) {
    const source = provider({
      fetch: fixture({
        repo: repository({
          releases: {
            totalCount: 1,
            nodes: [incomplete ? null : release('2026-01-03', [600])],
            pageInfo: { hasNextPage: false }
          }
        })
      })
    })
    const input: Project = {
      ...project,
      monthly_downloads: 130,
      metadata: { monthly_download_sources: { github: 30, npm: 80 } }
    }
    const before = structuredClone(input)
    const result = await source.enrich(input, now)
    assert.equal(result.monthly_downloads, 100)
    assert.deepEqual(result.metadata?.monthly_download_sources, { npm: 80 })
    assert.equal((await source.enrich(result, now)).monthly_downloads, 100)
    assert.deepEqual(input, before)
    const githubOnly = await source.enrich(
      {
        ...project,
        monthly_downloads: 30,
        metadata: { monthly_download_sources: { github: 30 } }
      },
      now
    )
    assert.equal(githubOnly.monthly_downloads, undefined)
    assert.equal(
      githubOnly.metadata?.monthly_download_sources?.github,
      undefined
    )
  }
})

test('unknown GitHub rate removes a stale zero while retaining another provider known zero', async () => {
  const source = provider({
    fetch: fixture({
      repo: repository({
        releases: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false } }
      })
    })
  })
  for (const withNpm of [false, true]) {
    const input: Project = {
      ...project,
      monthly_downloads: 0,
      metadata: {
        monthly_download_sources: withNpm
          ? { github: 0, npm: 0 }
          : { github: 0 }
      }
    }
    const before = structuredClone(input)
    const result = await source.enrich(input, now)
    assert.equal(result.monthly_downloads, withNpm ? 0 : undefined)
    assert.deepEqual(
      result.metadata?.monthly_download_sources,
      withNpm ? { npm: 0 } : {}
    )
    assert.deepEqual(await source.enrich(result, now), result)
    assert.deepEqual(input, before)
  }
})

test('root registry manifest warnings use cached existence but each project own registry IDs in full and reduced queries', async () => {
  for (const reduced of [false, true]) {
    const calls: string[] = []
    const warnings: string[] = []
    const source = provider({
      warn: (message) => warnings.push(message),
      fetch: (reduced ? recovering : fixture)({
        calls,
        repo: repository({
          packageJson: { __typename: 'Blob' },
          pyprojectToml: { __typename: 'Blob' }
        })
      })
    })
    await source.enrich(
      { ...project, npm_id: 'secret-npm', pypi_id: 'secret-pypi' },
      now
    )
    warnings.length = 0
    const count = calls.length
    await source.enrich({ ...project, github_id: 'OWNER/REPO' }, now)
    assert.equal(calls.length, count)
    assert.equal(warnings.length, 2)
    assert.match(warnings[0], /OWNER\/REPO.*package\.json.*npm_id/)
    assert.match(warnings[1], /OWNER\/REPO.*pyproject\.toml.*pypi_id/)
    assert.doesNotMatch(
      warnings.join('\n'),
      /private-token|secret-npm|secret-pypi/
    )
    warnings.length = 0
    await source.enrich({ ...project, npm_id: 'secret-npm' }, now)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /pypi_id/)
    warnings.length = 0
    await source.enrich({ ...project, pypi_id: 'secret-pypi' }, now)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /npm_id/)
  }
})

test('missing root manifests and omitted optional existence fields do not warn; malformed supplied fields fail closed in both queries', async () => {
  for (const reduced of [false, true]) {
    for (const fields of [{}, { packageJson: null, pyprojectToml: null }]) {
      const warnings: string[] = []
      await provider({
        warn: (message) => warnings.push(message),
        fetch: (reduced ? recovering : fixture)({ repo: repository(fields) })
      }).enrich(project, now)
      assert.ok(!warnings.some((message) => /npm_id|pypi_id/.test(message)))
    }
    for (const fields of [
      { packageJson: {} },
      { packageJson: { __typename: 'secret-content' } },
      { pyprojectToml: false }
    ]) {
      await assert.rejects(
        provider({
          fetch: (reduced ? recovering : fixture)({ repo: repository(fields) })
        }).enrich(project, now),
        (error) => {
          assert.match(String(error), /Invalid GitHub/)
          assert.doesNotMatch(String(error), /secret-content|private-token/)
          return true
        }
      )
    }
  }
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
  assert.equal(calls.filter((call) => call.includes('/releases?')).length, 1)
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
  for (const target of ['core', 'releases', 'commits']) {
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

test('contributors use exactly one per_page=1 anon request; last-page count, zero and unknown are distinct', async () => {
  for (const [body, headers, count, status] of [
    [[{}], link('/repos/owner/repo/contributors', 1234, 'last'), 1234, 200],
    [[], {}, 0, 200],
    [undefined, {}, 0, 204],
    [[{}], {}, 1, 200]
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

test('more than 100 releases are paged from the canonical route using embedded assets', async () => {
  for (const reduced of [false, true]) {
    const calls: string[] = []
    const repo = repository({ nameWithOwner: 'canonical/repo' })
    repo.releases.pageInfo.hasNextPage = true
    repo.releases.totalCount = 101
    const fetch = (reduced ? recovering : fixture)({
      repo,
      calls,
      handle: (url) => {
        if (!url.pathname.endsWith('/releases')) return undefined
        const page = Number(url.searchParams.get('page'))
        return Response.json(
          Array.from({ length: page === 1 ? 100 : 1 }, () => ({
            published_at: page === 2 ? '2025-12-03' : '2026-09-03',
            tag_name: 'v3.0.0',
            assets: [{ download_count: 1 }, { download_count: 1 }]
          })),
          { headers: page === 1 ? link(url.pathname, 2) : {} }
        )
      }
    })
    const result = await provider({ fetch }).enrich(project, now)
    assert.equal(result.release_count, 101)
    assert.equal(result.github_release_downloads, 202)
    assert.equal(result.monthly_downloads, 66)
    assert.deepEqual(
      calls.filter((call) => call.includes('/releases')),
      [
        '/repos/canonical/repo/releases?per_page=100&page=1',
        '/repos/canonical/repo/releases?per_page=100&page=2'
      ]
    )
  }
})

test('asset truncation in GraphQL switches to the REST release listing', async () => {
  const repo = repository()
  repo.releases.nodes[0].releaseAssets.pageInfo.hasNextPage = true
  const calls: string[] = []
  const result = await provider({ fetch: fixture({ repo, calls }) }).enrich(
    project,
    now
  )
  assert.equal(result.github_release_downloads, 120)
  assert.equal(calls.filter((call) => call.includes('/releases?')).length, 1)
})

test('release pagination that does not advance fails closed', async () => {
  for (const page of [1, 0]) {
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) =>
            url.pathname.endsWith('/releases')
              ? Response.json([], { headers: link(url.pathname, page) })
              : undefined
        })
      }).enrich(project, now),
      /Invalid GitHub pagination/
    )
  }
})

test('null or malformed embedded asset counts stay unknown or reject', async () => {
  for (const assets of [null, [null], [{}], [{ download_count: null }]]) {
    const result = await provider({
      fetch: recovering({
        handle: (url) =>
          url.pathname.endsWith('/releases')
            ? Response.json([{ published_at: '2026-09-03', assets }])
            : undefined
      })
    }).enrich({ ...project, github_release_downloads: 99 }, now)
    assert.equal(result.github_release_downloads, 99)
  }
  for (const assets of [{}, ['bad'], [{ download_count: -1 }]])
    await assert.rejects(
      provider({
        fetch: recovering({
          handle: (url) =>
            url.pathname.endsWith('/releases')
              ? Response.json([{ assets }])
              : undefined
        })
      }).enrich(project, now),
      /Invalid GitHub releases/
    )
})

test('a 451 repository block is reported with a safe reason and cached', async () => {
  for (const [reason, expected] of [
    ['dmca', 'dmca'],
    [undefined, 'legal'],
    ['secret-policy', 'other']
  ]) {
    let calls = 0
    const source = provider({
      fetch: async () => {
        calls++
        return Response.json(
          {
            message: 'Repository access blocked',
            block: reason === undefined ? {} : { reason }
          },
          { status: 451 }
        )
      }
    })
    const input = { ...project, star_count: 7 }
    const result = await source.enrich(input, now)
    assert.equal(result.metadata?.github_unavailable, 'blocked')
    assert.equal(result.metadata?.github_block_reason, expected)
    assert.equal(result.star_count, 7)
    await source.enrich(input, now)
    assert.equal(calls, 1)
    assert.deepEqual(input, { ...project, star_count: 7 })
  }
})

test('primary rate limits wait for reset and recover; long waits fail', async () => {
  const limited = (reset: number) =>
    Response.json(
      { message: 'API rate limit exceeded' },
      {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(reset)
        }
      }
    )
  let graphql = 0
  const warnings: string[] = []
  const result = await provider({
    warn: (message) => warnings.push(message),
    fetch: fixture({
      handle: (url) =>
        url.pathname === '/graphql' && ++graphql === 1
          ? limited(Math.floor(Date.now() / 1000))
          : undefined
    })
  }).enrich(project, now)
  assert.equal(result.commit_count, 80)
  assert.equal(graphql, 2)
  assert.match(warnings[0], /primary rate limit on POST \/graphql/)
  let calls = 0
  await assert.rejects(
    provider({
      fetch: async () => {
        calls++
        return limited(Math.floor(Date.now() / 1000) + 3600)
      }
    }).enrich(project, now),
    /HTTP 403/
  )
  assert.equal(calls, 1)
})

test('GraphQL server errors fall back to the reduced query; transport errors do not', async () => {
  const calls: string[] = []
  const warnings: string[] = []
  const result = await provider({
    warn: (message) => warnings.push(message),
    fetch: fixture({
      calls,
      handle: (url, init) =>
        url.pathname === '/graphql' && full(init)
          ? Response.json({ message: 'Bad gateway' }, { status: 502 })
          : undefined
    })
  }).enrich(project, now)
  assert.equal(result.commit_count, 80)
  assert.match(warnings[0], /server-error HTTP 502/)
  assert.equal(calls.filter((call) => call.startsWith('/graphql')).length, 2)
  const failure = new TypeError('fetch failed')
  await assert.rejects(
    provider({
      fetch: async () => {
        throw failure
      }
    }).enrich(project, now),
    (error: Error) =>
      /GitHub metadata request failed for owner\/repo/.test(error.message) &&
      error.cause !== undefined
  )
})

test('run cancellation stops GitHub requests', async () => {
  const controller = new AbortController()
  controller.abort(new Error('run aborted'))
  let calls = 0
  await assert.rejects(
    provider({
      signal: controller.signal,
      fetch: async () => {
        calls++
        return Response.json({})
      }
    }).enrich(project, now),
    /run aborted/
  )
  assert.equal(calls, 0)
})
