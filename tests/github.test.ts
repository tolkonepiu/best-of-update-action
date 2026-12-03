import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { GitHubProvider } from '../src/providers/github.ts'
import { normalizeLicense, renderLicense } from '../src/licenses.ts'
import { calculateProjectRank } from '../src/projects.ts'
import { hasResourceFault } from '../src/providers/github-schemas.ts'
import type { Dependencies } from '../src/http.ts'
import type { Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
function repository(extra: Record<string, unknown> = {}) {
  return {
    name: 'repo',
    nameWithOwner: 'owner/repo',
    url: 'https://github.com/owner/repo',
    description: 'Repository description',
    homepageUrl: 'https://example.org',
    createdAt: '2025-12-03T00:00:00Z',
    pushedAt: '2026-12-01T00:00:00Z',
    licenseInfo: { spdxId: 'MIT' },
    isArchived: false,
    stargazers: { totalCount: 0 },
    forks: { totalCount: 0 },
    watchers: { totalCount: 0 },
    openIssues: { totalCount: 0 },
    closedIssues: { totalCount: 0 },
    pullRequests: { totalCount: 0 },
    defaultBranchRef: {
      target: { history: { totalCount: 12 }, recent: { totalCount: 0 } }
    },
    releases: {
      totalCount: 1,
      nodes: [
        {
          publishedAt: '2026-09-03T00:00:00Z',
          tagName: 'v1.0',
          isDraft: false,
          isPrerelease: false,
          releaseAssets: { nodes: [{ downloadCount: 90 }] }
        }
      ]
    },
    ...extra
  }
}
function fake(repo = repository(), calls: string[] = []): typeof fetch {
  return async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/graphql')) {
      const body = z
        .object({
          variables: z.object({ owner: z.string(), since: z.string() })
        })
        .parse(JSON.parse(String(init?.body)))
      assert.equal(body.variables.owner, 'owner')
      assert.match(body.variables.since, /^2026-09/)
      return Response.json({ data: { repository: repo } })
    }
    if (url.includes('/license'))
      return Response.json({
        html_url: 'https://github.com/owner/repo/blob/main/LICENSE'
      })
    return Response.json([{ login: 'a' }, { login: 'b' }])
  }
}
function provider(deps: Dependencies = {}): GitHubProvider {
  return new GitHubProvider('secret', { retries: 0, ...deps })
}

test('GraphQL preserves manual maxima, captures real zeros and monthly release average; caches repo not project', async () => {
  const calls: string[] = []
  const source = provider({ fetch: fake(repository(), calls) })
  const first = await source.enrich(
    {
      name: 'manual',
      github_id: 'owner/repo',
      star_count: 7,
      license: 'Apache-2.0',
      monthly_downloads: 10
    },
    now
  )
  assert.equal(first.star_count, 7)
  assert.equal(first.license, 'Apache-2.0')
  assert.equal(first.commit_count, 12)
  assert.equal(first.recent_commit_count, 0)
  assert.equal(first.open_issue_count, 0)
  assert.equal(first.contributor_count, 2)
  assert.equal(first.monthly_downloads, 40)
  assert.equal(first.latest_stable_release_number, '1.0')
  const second = await source.enrich(
    { name: 'other', github_id: 'owner/repo' },
    now
  )
  assert.equal(second.license, 'MIT')
  assert.equal(second.star_count, 0)
  assert.deepEqual(
    calls.map((url) => new URL(url).pathname),
    ['/graphql', '/repos/owner/repo/license', '/repos/owner/repo/contributors']
  )
  assert.equal((await source.enrich(first, now)).monthly_downloads, 40)
})

test('recognized MIT uses the actual COPYING URL, preserves explicit file URLs and caches repository evidence', async () => {
  const calls: string[] = []
  const fileUrl = 'https://github.com/owner/repo/blob/stable/COPYING'
  const manualUrl = 'https://github.com/owner/repo/blob/custom/LICENSE.md'
  const base = fake(repository(), calls)
  const source = provider({
    fetch: async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/license')) {
        init?.signal?.throwIfAborted()
        calls.push(String(input))
        return Response.json({ html_url: fileUrl })
      }
      return base(input, init)
    }
  })
  const detected = await source.enrich(
    { name: 'repo', github_id: 'owner/repo' },
    now
  )
  assert.equal(detected.license, 'MIT')
  assert.equal(detected.license_url, fileUrl)
  assert.ok(renderLicense(detected).includes(`](<${fileUrl}>)`))
  assert.doesNotMatch(renderLicense(detected), /spdx\.org/)
  const manual = await source.enrich(
    { name: 'manual', github_id: 'owner/repo', license_url: manualUrl },
    now
  )
  assert.equal(manual.license_url, manualUrl)
  assert.equal(calls.length, 3)
})

test('NOASSERTION remains unknown with actual LICENSE URL and explicit YAML wins', async () => {
  const source = provider({
    fetch: fake(repository({ licenseInfo: { spdxId: 'NOASSERTION' } }))
  })
  const p = await source.enrich({ name: 'repo', github_id: 'owner/repo' }, now)
  assert.equal(p.license, 'NOASSERTION')
  assert.match(p.license_url!, /\/LICENSE$/)
  assert.equal(normalizeLicense(p.license, p.license_url).status, 'unknown')
  assert.match(renderLicense(p), /Unknown/)
  assert.match(renderLicense(p), /\/LICENSE/)
  assert.doesNotMatch(renderLicense(p), /Unlicensed/)
  const explicit = await source.enrich(
    { name: 'repo', github_id: 'owner/repo', license: 'Apache-2.0' },
    now
  )
  assert.equal(explicit.license, 'Apache-2.0')
})

for (const status of [401, 403, 404, 429, 502]) {
  test(`HTTP ${status} fails closed, no token in error`, async () => {
    let calls = 0
    const p = { name: 'manual', github_id: 'owner/repo', star_count: 50 }
    const source = new GitHubProvider('private-token', {
      retries: 0,
      fetch: async () => {
        calls++
        return Response.json({}, { status })
      }
    })
    await assert.rejects(source.enrich(p, now), (error) => {
      assert.match(String(error), /owner\/repo/)
      assert.match(String(error), new RegExp(String(status)))
      assert.doesNotMatch(String(error), /private-token/)
      return true
    })
    assert.deepEqual(p, {
      name: 'manual',
      github_id: 'owner/repo',
      star_count: 50
    })
    assert.equal(calls, status === 502 ? 2 : 1)
  })
}

for (const body of [
  {},
  null,
  [],
  { data: { repository: null } },
  { data: { repository: {} } },
  {
    data: { repository: repository() },
    errors: [{ message: 'secret-unrecognized-error' }]
  },
  {
    errors: [
      { message: 'Resource limits for this query exceeded' },
      { type: 'FORBIDDEN' }
    ]
  },
  { errors: [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }, { type: 'RATE_LIMITED' }] },
  {
    errors: [
      { type: 'MAX_NODE_LIMIT_EXCEEDED' },
      { message: 'secret-unrecognized-error' }
    ]
  },
  { data: { repository: repository() }, errors: [{ type: 'RATE_LIMITED' }] }
]) {
  test(`blank, malformed or partial GraphQL fails closed ${JSON.stringify(body).slice(0, 60)}`, async () => {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async () => {
          calls++
          return Response.json(body)
        }
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      /GitHub/
    )
    assert.equal(calls, 1)
  })
}

test('nullable releases/assets/default branch never fabricate a download zero', async () => {
  for (const releases of [
    { totalCount: 0, nodes: null },
    { totalCount: 1, nodes: [null] },
    { totalCount: 1, nodes: [{ releaseAssets: { nodes: [null] } }] },
    { totalCount: 0, nodes: [], edges: [] }
  ]) {
    const p = await provider({
      fetch: fake(repository({ defaultBranchRef: null, releases }))
    }).enrich(
      {
        name: 'repo',
        github_id: 'owner/repo',
        monthly_downloads: 12,
        github_release_downloads: 40
      },
      now
    )
    assert.equal(p.commit_count, undefined)
    assert.equal(p.monthly_downloads, 12)
    if ('edges' in releases) {
      assert.equal(p.github_release_downloads, 0)
      assert.equal(p.metadata?.github_release_downloads_incomplete, undefined)
    } else {
      assert.equal(p.github_release_downloads, 40)
      assert.equal(p.metadata?.github_release_downloads_incomplete, true)
    }
  }
})

test('bounded timeout rejects without partial metadata', async () => {
  await assert.rejects(
    provider({
      timeoutMs: 5,
      fetch: async (_input, init) =>
        new Promise((_resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error('test watchdog')),
            100
          )
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(init.signal!.reason)
            },
            { once: true }
          )
        })
    }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /GitHub/
  )
})

test('malformed numeric/date metadata rejects instead of silently dropping rank inputs', async () => {
  for (const extra of [
    { watchers: { totalCount: '2' } },
    { createdAt: '{}' },
    { pushedAt: 'bad' },
    { openIssues: {} }
  ]) {
    await assert.rejects(
      provider({ fetch: fake(repository(extra)) }).enrich(
        { name: 'repo', github_id: 'owner/repo' },
        now
      ),
      /Invalid GitHub/
    )
  }
})

function rest(
  releases: unknown,
  contributors: unknown = [],
  urls: string[] = [],
  fullName?: string
): typeof fetch {
  return async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = String(input)
    urls.push(url)
    if (url.includes('/contributors')) return Response.json(contributors)
    if (url.includes('/releases')) return Response.json(releases)
    if (url.includes('/commits')) return Response.json([])
    if (url.includes('/license')) return Response.json({})
    return Response.json({
      name: 'repo',
      full_name: fullName,
      html_url: '{}',
      created_at: '2025-01-01',
      stargazers_count: 0,
      forks_count: 0,
      subscribers_count: 0,
      license: { spdx_id: 'MIT' }
    })
  }
}

test('unauthenticated REST fallback uses canonical URL and does not fabricate unavailable issue counts', async () => {
  const urls: string[] = []
  const source = new GitHubProvider('', {
    retries: 0,
    fetch: rest([], [], urls, 'canonical/repo')
  })
  const p = await source.enrich(
    { name: 'repo', github_id: 'owner/repo', homepage: '{}' },
    now
  )
  assert.equal(p.github_url, 'https://github.com/owner/repo')
  assert.equal(p.homepage, p.github_url)
  assert.equal(p.open_issue_count, undefined)
  assert.equal(p.closed_issue_count, undefined)
  assert.equal(p.recent_commit_count, 0)
  assert.equal(p.github_id, 'owner/repo')
  assert.equal(p.updated_github_id, 'canonical/repo')
  assert.equal(new URL(urls[0]).pathname, '/repos/owner/repo')
  assert.ok(
    urls
      .slice(1)
      .every((url) =>
        new URL(url).pathname.startsWith('/repos/canonical/repo/')
      )
  )
  assert.equal(
    urls.some((url) => url.includes('/graphql')),
    false
  )
})

test('selected GraphQL structures fail closed when missing or malformed', async () => {
  for (const extra of [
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
    { defaultBranchRef: { target: { history: { totalCount: 1 } } } },
    {
      defaultBranchRef: { target: { history: null, recent: { totalCount: 0 } } }
    }
  ]) {
    await assert.rejects(
      provider({ fetch: fake(repository(extra)) }).enrich(
        { name: 'repo', github_id: 'owner/repo' },
        now
      ),
      /Invalid GitHub/
    )
  }
})

test('REST nullable release/assets skip aggregate and warn; malformed arrays reject', async () => {
  for (const releases of [[null], [{ assets: [null] }], [{ assets: null }]]) {
    const warnings: string[] = []
    const source = new GitHubProvider('', {
      fetch: rest(releases),
      warn: (message) => warnings.push(message),
      retries: 0
    })
    const p = await source.enrich(
      { name: 'repo', github_id: 'owner/repo', github_release_downloads: 50 },
      now
    )
    assert.equal(p.github_release_downloads, 50)
    assert.equal(p.metadata?.github_release_downloads_incomplete, true)
    assert.equal(warnings.length, 1)
  }
  for (const releases of [{}, [{ assets: {} }], [{ assets: ['bad'] }]]) {
    await assert.rejects(
      new GitHubProvider('', { fetch: rest(releases), retries: 0 }).enrich(
        { name: 'repo', github_id: 'owner/repo' },
        now
      ),
      /Invalid GitHub/
    )
  }
  for (const contributors of [{}, [null], ['bad']]) {
    await assert.rejects(
      new GitHubProvider('', {
        fetch: rest([], contributors),
        retries: 0
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      /Invalid GitHub contributor/
    )
  }
})

test('release pagination preserves existing aggregate and warns', async () => {
  const warnings: string[] = []
  const r = repository()
  Object.assign(r.releases, {
    pageInfo: { hasNextPage: true },
    totalCount: 101
  })
  const p = await provider({
    fetch: fake(r),
    warn: (message) => warnings.push(message)
  }).enrich(
    { name: 'repo', github_id: 'owner/repo', github_release_downloads: 200 },
    now
  )
  assert.equal(p.release_count, 101)
  assert.equal(p.github_release_downloads, 200)
  assert.equal(p.metadata?.github_release_downloads_incomplete, true)
  assert.equal(warnings.length, 1)
})

test('complete release aggregate clears stale incomplete marker', async () => {
  const source = provider({ fetch: fake() })
  const p = await source.enrich(
    {
      name: 'repo',
      github_id: 'owner/repo',
      metadata: { github_release_downloads_incomplete: true }
    },
    now
  )
  assert.equal(p.github_release_downloads, 90)
  assert.equal(
    Object.hasOwn(p.metadata!, 'github_release_downloads_incomplete'),
    false
  )
  assert.equal(
    (await source.enrich(p, now)).metadata?.github_release_downloads_incomplete,
    undefined
  )
})

test('contributors paginate through REST without repeating repository requests', async () => {
  const calls: string[] = []
  const base = fake(repository(), calls)
  const source = provider({
    fetch: async (input, init) => {
      const url = String(input)
      if (url.includes('/contributors')) {
        calls.push(url)
        return Response.json(
          [{ login: 'a' }],
          new URL(url).searchParams.get('page') === '1'
            ? {
                headers: {
                  link: '<https://api.github.com/repos/owner/repo/contributors?per_page=100&page=2>; rel="next"'
                }
              }
            : {}
        )
      }
      return base(input, init)
    }
  })
  assert.equal(
    (await source.enrich({ name: 'repo', github_id: 'owner/repo' }, now))
      .contributor_count,
    2
  )
  await source.enrich({ name: 'second', github_id: 'owner/repo' }, now)
  assert.equal(calls.length, 4)
})

function rateResponse(
  status: number,
  secondary = false,
  seconds = 1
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
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': secondary ? '17' : '0',
        'x-ratelimit-used': secondary ? '4983' : '5000',
        'x-ratelimit-resource': 'graphql',
        'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + seconds - 1)
      }
    }
  )
}

for (const status of [403, 429]) {
  test(`SDK retries primary ${status} at server reset and recovers`, async () => {
    const calls: number[] = []
    const warnings: string[] = []
    const base = fake()
    const source = provider({
      retries: 1,
      warn: (message) => warnings.push(message),
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        if (String(input).endsWith('/graphql')) {
          calls.push(Date.now())
          if (calls.length === 1) return rateResponse(status)
        }
        return base(input, init)
      }
    })
    const p = await source.enrich(
      { name: 'repo', github_id: 'owner/repo' },
      now
    )
    assert.equal(p.commit_count, 12)
    assert.equal(calls.length, 2)
    assert.ok(calls[1] - calls[0] >= 1000, 'must wait the full server second')
    assert.equal(warnings.length, 1)
    assert.match(
      warnings[0],
      /owner\/repo.*retry at.*type=primary, attempts=1, rateLimitRetryCount=1, waitMs=\d+/
    )
    assert.match(
      warnings[0],
      /limit=5000, remaining=0, used=5000, reset=\d{4}-\d\d-\d\dT.*Z, resource=graphql, retryAfter=1/
    )
  })
}

test('SDK retries secondary rate limit and GraphQL RATE_LIMITED without dropping metadata', async () => {
  for (const graphql of [false, true]) {
    let calls = 0
    const warnings: string[] = []
    const base = fake()
    const source = provider({
      retries: 1,
      warn: (message) => warnings.push(message),
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        if (String(input).endsWith('/graphql') && ++calls === 1) {
          return graphql
            ? Response.json(
                { errors: [{ type: 'RATE_LIMITED' }] },
                {
                  headers: {
                    'x-ratelimit-reset': String(Math.floor(Date.now() / 1000)),
                    'x-ratelimit-remaining': '0'
                  }
                }
              )
            : rateResponse(403, true)
        }
        return base(input, init)
      }
    })
    assert.equal(
      (await source.enrich({ name: 'repo', github_id: 'owner/repo' }, now))
        .commit_count,
      12
    )
    assert.equal(calls, 2)
    assert.equal(warnings.length, 1)
    assert.match(
      warnings[0],
      graphql ? /HTTP 200.*type=primary/ : /HTTP 403.*type=secondary/
    )
    assert.match(
      warnings[0],
      graphql
        ? /attempts=1, rateLimitRetryCount=1, waitMs=\d+/
        : /attempts=1, rateLimitRetryCount=1, waitMs=1000/
    )
    assert.match(warnings[0], graphql ? /remaining=0/ : /remaining=17/)
  }
})

test('ordinary 403 is never retried, even with retry allowance', async () => {
  let calls = 0
  const source = provider({
    retries: 2,
    fetch: async (_input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      return Response.json(
        { message: 'Resource not accessible by integration secret-body' },
        {
          status: 403,
          headers: {
            'x-ratelimit-limit': 'Infinity',
            'x-ratelimit-remaining': 'NaN',
            'x-ratelimit-used': '-4',
            'x-ratelimit-reset': 'secret-reset',
            'x-ratelimit-resource': 'secret',
            'retry-after': 'secret-retry-after'
          }
        }
      )
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    (error) => {
      assert.match(String(error), /owner\/repo.*403.*forbidden.*type=unknown/)
      assert.doesNotMatch(
        String(error),
        /secret|type=primary|type=secondary|limit=|remaining=|used=|reset=|resource=|retryAfter=/
      )
      return true
    }
  )
  assert.equal(calls, 1)
})

test('SDK retry cap and over-budget waits fail closed with safe retry time diagnostics', async () => {
  for (const [retries, seconds, expectedCalls] of [
    [0, 1, 1],
    [1, 1, 2],
    [1, 600, 1]
  ]) {
    let calls = 0
    const warnings: string[] = []
    const source = provider({
      retries,
      rateLimitBudgetMs: 10_000,
      warn: (message) => warnings.push(message),
      fetch: async (_input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        return rateResponse(429, retries !== 0, seconds)
      }
    })
    const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
    await assert.rejects(source.enrich(project, now), (error) => {
      assert.match(String(error), /owner\/repo.*429.*retry at/)
      assert.match(
        String(error),
        retries === 0
          ? /type=primary.*remaining=0.*reset=.*Z.*resource=graphql/
          : /type=secondary.*remaining=17.*resource=graphql/
      )
      assert.doesNotMatch(String(error), /secret|secondary rate limit/i)
      return true
    })
    assert.equal(calls, expectedCalls)
    assert.equal(warnings.length, expectedCalls)
    assert.equal(project.star_count, 7)
  }
})

test('SDK accounts for accumulated waits per request, not just each individual retry', async () => {
  let calls = 0
  const source = provider({
    retries: 3,
    rateLimitBudgetMs: 5000,
    clock: { now: () => 0, sleep: async () => {}, random: () => 0 },
    fetch: async (_input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      return rateResponse(429, true, 3)
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /exceeds remaining rate-limit wait budget/
  )
  assert.equal(calls, 2)
})

test('concurrent repository requests have independent retry budgets', async () => {
  const calls = new Map<string, number>()
  const warnings: string[] = []
  const source = provider({
    retries: 1,
    rateLimitBudgetMs: 10_000,
    warn: (message) => warnings.push(message),
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      if (new URL(String(input)).pathname.endsWith('/license'))
        return Response.json({})
      if (!String(input).endsWith('/graphql')) return Response.json([])
      const body = z
        .object({ variables: z.object({ repo: z.string() }) })
        .parse(JSON.parse(String(init?.body)))
      const count = (calls.get(body.variables.repo) ?? 0) + 1
      calls.set(body.variables.repo, count)
      if (count === 1) {
        const response = rateResponse(429, true)
        const first = body.variables.repo === 'one'
        response.headers.set('x-ratelimit-limit', first ? '100' : '200')
        response.headers.set('x-ratelimit-remaining', first ? '11' : '22')
        response.headers.set('x-ratelimit-resource', first ? 'core' : 'graphql')
        return response
      }
      return Response.json({ data: { repository: repository() } })
    }
  })
  const projects = await Promise.all(
    ['one', 'two'].map((repo) =>
      source.enrich({ name: repo, github_id: `owner/${repo}` }, now)
    )
  )
  assert.deepEqual(
    projects.map((p) => p.commit_count),
    [12, 12]
  )
  assert.deepEqual([...calls.values()], [2, 2])
  assert.equal(warnings.length, 2)
  const first = warnings.find((warning) => warning.includes('owner/one'))
  const second = warnings.find((warning) => warning.includes('owner/two'))
  assert.ok(first)
  assert.ok(second)
  assert.match(first, /type=secondary.*limit=100, remaining=11.*resource=core/)
  assert.match(first, /attempts=1, rateLimitRetryCount=1/)
  assert.doesNotMatch(first, /remaining=22|limit=200|resource=graphql/)
  assert.match(
    second,
    /type=secondary.*limit=200, remaining=22.*resource=graphql/
  )
  assert.doesNotMatch(second, /remaining=11|limit=100|resource=core/)
  assert.match(second, /attempts=1, rateLimitRetryCount=1/)
})

test('primary reset never shortens a longer server Retry-After', async () => {
  const calls: number[] = []
  const base = fake()
  const source = provider({
    retries: 1,
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      if (String(input).endsWith('/graphql')) {
        calls.push(Date.now())
        if (calls.length === 1)
          return Response.json(
            { message: 'API rate limit exceeded' },
            {
              status: 429,
              headers: { 'retry-after': '1', 'x-ratelimit-remaining': '0' }
            }
          )
      }
      return base(input, init)
    }
  })
  assert.equal(
    (await source.enrich({ name: 'repo', github_id: 'owner/repo' }, now))
      .commit_count,
    12
  )
  assert.equal(calls.length, 2)
  assert.ok(calls[1] - calls[0] >= 1000)
})

test('unidentified 429 fails closed instead of quadratic SDK retries', async () => {
  let calls = 0
  const source = provider({
    retries: 2,
    fetch: async (_input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      return Response.json(
        { message: 'Too many requests' },
        {
          status: 429,
          headers: { 'retry-after': new Date(Date.now() + 1000).toUTCString() }
        }
      )
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    (error) => {
      assert.match(
        String(error),
        /owner\/repo.*429.*not identified by SDK.*retry at.*type=unknown/
      )
      assert.match(String(error), /retryAfter=\d{4}-\d\d-\d\dT.*Z/)
      assert.doesNotMatch(
        String(error),
        /limit=|remaining=|used=|reset=|resource=/
      )
      return true
    }
  )
  assert.equal(calls, 1)
})

test('request budget aborts in-flight SDK transport and never returns partial metadata', async () => {
  let aborted = false
  const source = new GitHubProvider('', {
    retries: 0,
    rateLimitBudgetMs: 100,
    timeoutMs: 1000,
    fetch: async (_input, init) => {
      const signal = init?.signal
      assert.ok(signal)
      signal.throwIfAborted()
      return new Promise((_resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            aborted = true
            reject(signal.reason)
          },
          { once: true }
        )
      })
    }
  })
  const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
  await assert.rejects(
    source.enrich(project, now),
    /owner\/repo.*wait budget exhausted.*retry at/
  )
  assert.equal(aborted, true)
  assert.deepEqual(project, {
    name: 'manual',
    github_id: 'owner/repo',
    star_count: 7
  })
})

test('default SDK transient retries recover after three HTTP 500 failures', async () => {
  let calls = 0
  const base = fake()
  const source = new GitHubProvider('secret', {
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      if (String(input).endsWith('/graphql') && ++calls <= 3) {
        return Response.json(
          { message: 'Temporary server error' },
          { status: 500 }
        )
      }
      return base(input, init)
    }
  })
  const project = await source.enrich(
    { name: 'repo', github_id: 'owner/repo' },
    now
  )
  assert.equal(project.commit_count, 12)
  assert.equal(calls, 4)
})

for (const retries of [0, 1]) {
  test(`explicit SDK transient retry override ${retries} is honored`, async () => {
    let calls = 0
    const source = new GitHubProvider('', {
      retries,
      fetch: async (_input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        return Response.json(
          { message: 'Temporary server error' },
          { status: 500 }
        )
      }
    })
    await assert.rejects(
      source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      (error) => {
        assert.match(String(error), /owner\/repo.*500/)
        assert.match(
          String(error),
          new RegExp(`attempts=${retries + 1}, rateLimitRetryCount=0`)
        )
        return true
      }
    )
    assert.equal(calls, retries + 1)
  })
}

const committedDate = '2026-11-25T00:00:00Z'
function measuredRepository() {
  return repository({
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
      nodes: [
        {
          publishedAt: '2026-09-03T00:00:00Z',
          tagName: 'v2.0.0',
          isDraft: false,
          isPrerelease: false,
          releaseAssets: { nodes: [{ downloadCount: 90 }] }
        },
        {
          publishedAt: '2026-08-03T00:00:00Z',
          tagName: 'v1.0.0',
          isDraft: false,
          isPrerelease: false,
          releaseAssets: { nodes: [{ downloadCount: 30 }] }
        }
      ]
    }
  })
}
function measuredCore(extra: Record<string, unknown> = {}) {
  return {
    ...measuredRepository(),
    defaultBranchRef: { target: { committedDate } },
    releases: { totalCount: 2 },
    ...extra
  }
}
const resourceEnvelope = {
  errors: [{ message: 'Resource limits for this query exceeded.' }]
}
const restMeasuredReleases = [
  {
    published_at: '2026-09-03T00:00:00Z',
    tag_name: 'v2.0.0',
    draft: false,
    prerelease: false,
    assets: [{ download_count: 90 }]
  },
  {
    published_at: '2026-08-03T00:00:00Z',
    tag_name: 'v1.0.0',
    draft: false,
    prerelease: false,
    assets: [{ download_count: 30 }]
  }
]

function recoveryFetch(
  calls: string[],
  options: {
    fault?: unknown
    coreEnvelope?: unknown
    releases?: unknown
    releaseStatus?: number
    paginated?: boolean
  } = {}
): typeof fetch {
  return async (input, init) => {
    init?.signal?.throwIfAborted()
    const url = new URL(String(input))
    if (url.pathname === '/graphql') {
      const body = z
        .object({ query: z.string() })
        .parse(JSON.parse(String(init?.body)))
      if (body.query.includes('history')) {
        calls.push('full')
        return Response.json(options.fault ?? resourceEnvelope)
      }
      calls.push('core')
      assert.doesNotMatch(body.query, /history|releaseAssets/)
      for (const field of [
        'stargazers',
        'forks',
        'watchers',
        'openIssues:issues',
        'closedIssues:issues',
        'pullRequests',
        'releases',
        'totalCount',
        'committedDate'
      ])
        assert.ok(body.query.includes(field), field)
      return Response.json(
        options.coreEnvelope ?? { data: { repository: measuredCore() } }
      )
    }
    if (url.pathname.endsWith('/releases')) {
      calls.push('releases')
      assert.equal(url.searchParams.get('per_page'), '100')
      return Response.json(options.releases ?? restMeasuredReleases, {
        status: options.releaseStatus ?? 200,
        headers: options.paginated
          ? {
              link: '<https://api.github.com/repos/owner/repo/releases?page=2>; rel="next"'
            }
          : {}
      })
    }
    if (url.pathname.endsWith('/commits')) {
      const recent = url.searchParams.has('since')
      calls.push(recent ? 'recent' : 'commits')
      assert.equal(url.searchParams.get('per_page'), '1')
      if (recent)
        assert.equal(url.searchParams.get('since'), '2026-09-04T00:00:00.000Z')
      return Response.json(
        [{ commit: { committer: { date: '2026-12-01T00:00:00Z' } } }],
        {
          headers: {
            link: `<https://api.github.com/repos/owner/repo/commits?page=${recent ? 16 : 80}>; rel="last"`
          }
        }
      )
    }
    if (url.pathname.endsWith('/license')) {
      calls.push('license')
      return Response.json({
        html_url: 'https://github.com/owner/repo/blob/main/LICENSE'
      })
    }
    calls.push('contributors')
    return Response.json([{ login: 'a' }, { login: 'b' }])
  }
}

test('one resource-limit recovery preserves fresh complete metadata and project rank', async () => {
  const project = {
    name: 'repo',
    github_id: 'owner/repo',
    monthly_downloads: 5,
    star_count: 70
  }
  const normalCalls: string[] = []
  const normalSource = provider({
    fetch: fake(measuredRepository(), normalCalls)
  })
  const normal = await normalSource.enrich(project, now)
  await normalSource.enrich(project, now)
  assert.equal(normalCalls.length, 3)
  for (const fault of [
    resourceEnvelope,
    {
      data: { repository: { closedIssues: { totalCount: -1 } } },
      errors: [
        {
          type: 'RESOURCE_LIMITS_EXCEEDED',
          message: 'Resource limits for this query exceeded'
        },
        {
          type: 'RESOURCE_LIMITS_EXCEEDED',
          message: 'Resource limits for this query exceeded'
        }
      ]
    },
    {
      data: { repository: { closedIssues: { totalCount: -1 } } },
      errors: [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }]
    },
    {
      errors: [
        {
          type: 'MAX_NODE_LIMIT_EXCEEDED',
          message: 'Something went wrong while executing your query'
        }
      ]
    }
  ]) {
    const calls: string[] = []
    const warnings: string[] = []
    const source = provider({
      fetch: recoveryFetch(calls, { fault }),
      warn: (message) => warnings.push(message)
    })
    const recovered = await source.enrich(project, now)
    assert.deepEqual(recovered, normal)
    assert.equal(recovered.closed_issue_count, 32)
    assert.equal(recovered.pr_count, 7)
    assert.equal(recovered.release_count, 2)
    assert.equal(recovered.open_issue_count, 0)
    assert.equal(recovered.commit_count, 80)
    assert.equal(recovered.recent_commit_count, 16)
    assert.equal(recovered.last_commit_pushed_at, committedDate)
    assert.equal(recovered.github_release_downloads, 120)
    assert.equal(recovered.monthly_downloads, 35)
    assert.equal(
      calculateProjectRank(recovered, now),
      calculateProjectRank(normal, now)
    )
    assert.deepEqual(calls, [
      'full',
      'core',
      'releases',
      'commits',
      'recent',
      'license',
      'contributors'
    ])
    await source.enrich(project, now)
    assert.equal(calls.length, 7)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /owner\/repo: resource-limit/)
    assert.doesNotMatch(warnings[0], /Something went wrong|totalCount/)
  }
})

test('resource classifier recognizes verified code but rejects every mixed unknown/auth/rate envelope', () => {
  const resource = {
    type: 'RESOURCE_LIMITS_EXCEEDED',
    message: 'Resource limits for this query exceeded'
  }
  assert.equal(hasResourceFault({ errors: [resource, resource] }), true)
  for (const type of ['FORBIDDEN', 'RATE_LIMITED', 'UNRECOGNIZED']) {
    assert.equal(hasResourceFault({ errors: [resource, { type }] }), false)
  }
})

test('resource recovery aborts on REST failure without merging partial project data', async () => {
  const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
  const calls: string[] = []
  await assert.rejects(
    provider({ fetch: recoveryFetch(calls, { releaseStatus: 500 }) }).enrich(
      project,
      now
    ),
    /owner\/repo.*500/
  )
  assert.deepEqual(project, {
    name: 'manual',
    github_id: 'owner/repo',
    star_count: 7
  })
  assert.deepEqual(calls, ['full', 'core', 'releases'])
})

test('reduced schema remains strict with safe issue paths and no second alternate path', async () => {
  for (const coreEnvelope of [
    {
      data: {
        repository: measuredCore({
          closedIssues: { totalCount: 'secret-malicious-value' }
        })
      }
    },
    {
      data: { repository: measuredCore({ defaultBranchRef: { target: {} } }) }
    },
    resourceEnvelope
  ]) {
    const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
    const calls: string[] = []
    await assert.rejects(
      provider({ fetch: recoveryFetch(calls, { coreEnvelope }) }).enrich(
        project,
        now
      ),
      (error) => {
        if ('data' in coreEnvelope) {
          assert.match(
            String(error),
            /core metadata.*owner\/repo.*HTTP 200.*data.repository.(closedIssues.totalCount|defaultBranchRef.target.committedDate):invalid_type/
          )
          assert.doesNotMatch(String(error), /secret-malicious-value/)
          assert.match(
            String(error),
            /expected=(number|string) actual=(string|undefined)/
          )
          assert.match(
            String(error),
            /operation=POST \/graphql \(core metadata\), status=200, contentType=application\/json, type=unknown, attempts=1/
          )
        } else assert.match(String(error), /GitHub query resource limit/)
        return true
      }
    )
    assert.deepEqual(calls, ['full', 'core'])
    assert.deepEqual(project, {
      name: 'manual',
      github_id: 'owner/repo',
      star_count: 7
    })
  }
})

test('fatal GitHub schema diagnostics describe root kinds and safe response metadata', async () => {
  for (const [raw, kind] of [
    [null, 'null'],
    [[], 'array'],
    ['secret_body', 'string'],
    [
      {
        data: {
          repository: repository({ stargazers: { totalCount: 'secret_body' } })
        }
      },
      'object'
    ]
  ] as const) {
    const source = provider({
      fetch: async () =>
        Response.json(raw, {
          headers: {
            'content-type': 'application/json; secret=secret_header',
            'x-github-request-id': 'E7DE:23BEA6:E4643:17AA5B:6B114E44',
            authorization: 'secret_header',
            'set-cookie': 'secret_header',
            link: 'https://secret_header'
          }
        })
    })
    await assert.rejects(
      source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      (error) => {
        const message = String(error)
        if (raw === null) {
          // Octokit dereferences null before returning data to our schema.
          assert.match(message, /HTTP 200.*SDK response handling failed/)
          assert.match(message, /phase=sdk/)
          assert.doesNotMatch(message, /root=/)
        } else {
          assert.match(message, /Invalid GitHub metadata.*HTTP 200/)
          assert.match(message, new RegExp(`root=${kind}`))
          assert.match(
            message,
            /(<root>:invalid_type expected=object actual=(array|string)|data.repository.stargazers.totalCount:invalid_type expected=number actual=string)/
          )
        }
        assert.match(
          message,
          /operation=POST \/graphql \(metadata\), status=200, contentType=application\/json, requestId=E7DE:23BEA6:E4643:17AA5B:6B114E44/
        )
        assert.match(message, /attempts=1, rateLimitRetryCount=0/)
        assert.doesNotMatch(message, /secret_|query\(/)
        return true
      }
    )
  }
})

test('fatal GitHub REST null reaches schema diagnostics without extra requests', async () => {
  let calls = 0
  const source = new GitHubProvider('', {
    retries: 0,
    fetch: async () => {
      calls++
      return Response.json(null)
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /Invalid GitHub metadata.*HTTP 200.*root=null; <root>:invalid_type expected=object actual=null/
  )
  assert.equal(calls, 1)
})

test('fatal GitHub HTTP diagnostics retain operation and last response after exhaustion', async () => {
  let calls = 0
  const source = new GitHubProvider('', {
    retries: 0,
    fetch: async () => {
      calls++
      return new Response('secret_body', {
        status: 502,
        headers: {
          'content-type': 'text/html; token=secret_header',
          'x-github-request-id': 'ABCD:1234'
        }
      })
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    (error) => {
      assert.match(
        String(error),
        /HTTP 502.*operation=GET \/repos\/\{owner\}\/\{repo\} \(metadata\), status=502, contentType=text\/html, requestId=ABCD:1234/
      )
      assert.match(String(error), /attempts=1/)
      assert.doesNotMatch(String(error), /secret_/)
      return true
    }
  )
  assert.equal(calls, 1)
})

test('resource recovery skips commit REST for nullable branches and preserves incomplete assets', async () => {
  for (const defaultBranchRef of [null, { target: null }]) {
    const calls: string[] = []
    const p = await provider({
      fetch: recoveryFetch(calls, {
        coreEnvelope: {
          data: { repository: measuredCore({ defaultBranchRef }) }
        },
        ...(defaultBranchRef === null
          ? { releases: [{ ...restMeasuredReleases[0], assets: [null] }] }
          : { paginated: true })
      })
    }).enrich(
      { name: 'repo', github_id: 'owner/repo', monthly_downloads: 5 },
      now
    )
    assert.equal(p.commit_count, undefined)
    assert.equal(p.recent_commit_count, undefined)
    assert.equal(p.closed_issue_count, 32)
    assert.equal(p.release_count, 2)
    assert.equal(p.github_release_downloads, undefined)
    assert.equal(p.monthly_downloads, 5)
    assert.equal(p.metadata?.github_release_downloads_incomplete, true)
    assert.deepEqual(calls, [
      'full',
      'core',
      'releases',
      'license',
      'contributors'
    ])
  }
})

test('exhausted GraphQL server response retries recover fresh metadata and rank once', async () => {
  const project = {
    name: 'repo',
    github_id: 'owner/repo',
    monthly_downloads: 5,
    star_count: 70
  }
  const normal = await provider({ fetch: fake(measuredRepository()) }).enrich(
    project,
    now
  )
  const calls: string[] = []
  const warnings: string[] = []
  const alternate = recoveryFetch(calls)
  const source = new GitHubProvider('secret', {
    retries: 1,
    warn: (message) => warnings.push(message),
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      if (String(input).endsWith('/graphql')) {
        const body = z
          .object({ query: z.string() })
          .parse(JSON.parse(String(init?.body)))
        if (body.query.includes('history')) {
          calls.push('full')
          return Response.json(
            { message: 'secret-server-body' },
            { status: 500 }
          )
        }
      }
      return alternate(input, init)
    }
  })
  const recovered = await source.enrich(project, now)
  assert.deepEqual(recovered, normal)
  assert.equal(
    calculateProjectRank(recovered, now),
    calculateProjectRank(normal, now)
  )
  assert.deepEqual(calls, [
    'full',
    'full',
    'core',
    'releases',
    'commits',
    'recent',
    'license',
    'contributors'
  ])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /owner\/repo: server-error HTTP 500, attempts=2/)
  assert.doesNotMatch(warnings[0], /resource-limit|secret/)
  await source.enrich(project, now)
  assert.equal(calls.length, 8)
})

test('exhausted server core query fails without another alternate or partial merge', async () => {
  const calls: string[] = []
  const warnings: string[] = []
  const source = provider({
    retries: 1,
    warn: (message) => warnings.push(message),
    fetch: async (_input, init) => {
      init?.signal?.throwIfAborted()
      const body = z
        .object({ query: z.string() })
        .parse(JSON.parse(String(init?.body)))
      calls.push(body.query.includes('history') ? 'full' : 'core')
      return Response.json({ message: 'server unavailable' }, { status: 500 })
    }
  })
  const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
  await assert.rejects(
    source.enrich(project, now),
    /owner\/repo.*500.*attempts=2, rateLimitRetryCount=0/
  )
  assert.deepEqual(calls, ['full', 'full', 'core', 'core'])
  assert.equal(warnings.length, 1)
  assert.deepEqual(project, {
    name: 'manual',
    github_id: 'owner/repo',
    star_count: 7
  })
})

test('observed server 500 followed by request deadline does not start alternate collection', async () => {
  // Let the SDK write pacing slot become available before this intentionally tiny deadline.
  await new Promise((resolve) => setTimeout(resolve, 1100))
  let calls = 0
  const warnings: string[] = []
  const source = provider({
    retries: 1,
    rateLimitBudgetMs: 100,
    warn: (message) => warnings.push(message),
    fetch: async (_input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      return Response.json({ message: 'server unavailable' }, { status: 500 })
    }
  })
  await assert.rejects(
    source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /wait budget exhausted.*attempts=1/
  )
  assert.equal(calls, 1)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /query recovery/)
})

test('network and SDK-synthetic 500 are not confirmed server responses', async () => {
  for (const synthetic of [false, true]) {
    let calls = 0
    const warnings: string[] = []
    const source = provider({
      retries: synthetic ? 0 : 1,
      warn: (message) => warnings.push(message),
      fetch: async (_input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        if (synthetic)
          return Response.json({
            errors: [
              {
                type: 'UNRECOGNIZED',
                message: 'Something went wrong while executing your query'
              }
            ]
          })
        if (calls === 1) return Response.json({}, { status: 500 })
        throw new TypeError('secret-network-exception')
      }
    })
    await assert.rejects(
      source.enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      (error) => {
        assert.match(String(error), /owner\/repo.*500.*attempts=/)
        assert.doesNotMatch(String(error), /secret-network-exception/)
        return true
      }
    )
    assert.equal(calls, synthetic ? 1 : 2)
    assert.equal(warnings.length, 0)
  }
})

test('canonical GraphQL identity routes license/contributors without mutating source ID or rank', async () => {
  const project = {
    name: 'manual',
    github_id: 'owner/repo',
    license: 'Apache-2.0',
    star_count: 70,
    monthly_downloads: 5
  }
  const info = {
    ...measuredRepository(),
    licenseInfo: { spdxId: 'NOASSERTION' }
  }
  const normal = await provider({ fetch: fake(info) }).enrich(project, now)
  const paths: string[] = []
  const source = provider({
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      assert.equal(init?.redirect, 'error')
      const url = new URL(String(input))
      paths.push(url.pathname)
      if (url.pathname === '/graphql')
        return Response.json({
          data: { repository: { ...info, nameWithOwner: 'canonical/renamed' } }
        })
      if (!url.pathname.startsWith('/repos/canonical/renamed/'))
        throw new TypeError('old alias redirect rejected')
      if (url.pathname.endsWith('/license'))
        return Response.json({
          html_url: 'https://github.com/canonical/renamed/blob/main/LICENSE'
        })
      return Response.json([{ login: 'a' }, { login: 'b' }])
    }
  })
  const result = await source.enrich(project, now)
  assert.deepEqual(paths, [
    '/graphql',
    '/repos/canonical/renamed/license',
    '/repos/canonical/renamed/contributors'
  ])
  assert.equal(result.updated_github_id, 'canonical/renamed')
  assert.equal(result.github_id, 'owner/repo')
  assert.equal(result.github_url, 'https://github.com/owner/repo')
  assert.equal(result.license, 'Apache-2.0')
  assert.equal(
    result.license_url,
    'https://github.com/canonical/renamed/blob/main/LICENSE'
  )
  assert.equal(result.star_count, 70)
  assert.equal(result.monthly_downloads, 35)
  assert.equal(
    calculateProjectRank(result, now),
    calculateProjectRank(normal, now)
  )
  assert.deepEqual(project, {
    name: 'manual',
    github_id: 'owner/repo',
    license: 'Apache-2.0',
    star_count: 70,
    monthly_downloads: 5
  })
  await source.enrich(project, now)
  assert.equal(paths.length, 3)
})

test('canonical reduced identity routes every heavy REST section and tail after resource/server recovery', async () => {
  for (const server of [false, true]) {
    const calls: string[] = []
    const paths: string[] = []
    const alternate = recoveryFetch(calls, {
      coreEnvelope: {
        data: {
          repository: measuredCore({
            nameWithOwner: 'canonical/renamed',
            licenseInfo: { spdxId: 'NOASSERTION' }
          })
        }
      }
    })
    const source = provider({
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        const url = new URL(String(input))
        if (url.pathname === '/graphql') {
          const body = z
            .object({ query: z.string() })
            .parse(JSON.parse(String(init?.body)))
          if (server && body.query.includes('history')) {
            calls.push('full')
            return Response.json({}, { status: 500 })
          }
        } else {
          paths.push(url.pathname)
          if (!url.pathname.startsWith('/repos/canonical/renamed/'))
            throw new TypeError('old alias redirect rejected')
          if (url.pathname.endsWith('/license')) {
            calls.push('license')
            return Response.json({
              html_url: 'https://github.com/canonical/renamed/blob/main/LICENSE'
            })
          }
        }
        return alternate(input, init)
      }
    })
    const result = await source.enrich(
      { name: 'repo', github_id: 'owner/repo' },
      now
    )
    assert.deepEqual(calls, [
      'full',
      'core',
      'releases',
      'commits',
      'recent',
      'license',
      'contributors'
    ])
    assert.deepEqual(paths, [
      '/repos/canonical/renamed/releases',
      '/repos/canonical/renamed/commits',
      '/repos/canonical/renamed/commits',
      '/repos/canonical/renamed/license',
      '/repos/canonical/renamed/contributors'
    ])
    assert.equal(result.updated_github_id, 'canonical/renamed')
    assert.equal(result.github_id, 'owner/repo')
    assert.equal(result.closed_issue_count, 32)
    assert.equal(result.pr_count, 7)
    assert.equal(result.release_count, 2)
    assert.equal(result.commit_count, 80)
    assert.equal(result.recent_commit_count, 16)
    assert.equal(result.github_release_downloads, 120)
    assert.equal(result.license, 'NOASSERTION')
  }
})

test('missing canonical GitHub identity safely uses validated original ID', async () => {
  for (const nameWithOwner of [undefined, null]) {
    const calls: string[] = []
    const result = await provider({
      fetch: fake(repository({ nameWithOwner }), calls)
    }).enrich({ name: 'repo', github_id: 'owner/repo' }, now)
    assert.equal(result.updated_github_id, undefined)
    assert.equal(result.github_id, 'owner/repo')
    assert.deepEqual(
      calls.map((url) => new URL(url).pathname),
      [
        '/graphql',
        '/repos/owner/repo/license',
        '/repos/owner/repo/contributors'
      ]
    )
  }
})

test('invalid canonical GitHub identities fail safely before any followup request', async () => {
  for (const nameWithOwner of [
    '../x',
    'owner/../bad',
    'https://secret.evil/owner/repo',
    ''
  ]) {
    const calls: string[] = []
    const project = { name: 'repo', github_id: 'owner/repo' }
    await assert.rejects(
      provider({ fetch: fake(repository({ nameWithOwner }), calls) }).enrich(
        project,
        now
      ),
      (error) => {
        assert.equal(String(error), 'Error: Invalid GitHub repository ID')
        return true
      }
    )
    assert.equal(calls.length, 1)
    assert.deepEqual(project, { name: 'repo', github_id: 'owner/repo' })
  }
  const calls: string[] = []
  await assert.rejects(
    provider({
      fetch: recoveryFetch(calls, {
        coreEnvelope: {
          data: { repository: measuredCore({ nameWithOwner: '../secret' }) }
        }
      })
    }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /^Error: Invalid GitHub repository ID$/
  )
  assert.deepEqual(calls, ['full', 'core'])
  const restCalls: string[] = []
  await assert.rejects(
    new GitHubProvider('', {
      retries: 0,
      fetch: rest([], [], restCalls, 'https://secret.evil/a/b')
    }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /^Error: Invalid GitHub repository ID$/
  )
  assert.equal(restCalls.length, 1)
})

const notFoundEnvelope = {
  data: { repository: null },
  errors: [
    {
      type: 'NOT_FOUND',
      path: ['repository'],
      message: 'secret-unavailable-message'
    }
  ]
}

test('exact GitHub NOT_FOUND produces copied unavailable status without fabricated metadata or followups', async () => {
  for (const envelope of [
    notFoundEnvelope,
    { data: { repository: null }, errors: [{ type: 'NOT_FOUND' }] },
    {
      data: { repository: null },
      errors: [
        {
          type: 'NOT_FOUND',
          message: 'Something went wrong while executing your query'
        }
      ]
    }
  ]) {
    let calls = 0
    const warnings: string[] = []
    const source = provider({
      warn: (message) => warnings.push(message),
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        assert.equal(new URL(String(input)).pathname, '/graphql')
        return Response.json(envelope)
      }
    })
    const project: Project = {
      name: 'manual',
      github_id: 'owner/repo',
      npm_id: 'package',
      star_count: 7,
      monthly_downloads: 12,
      metadata: { commercial: true, github_block_reason: 'dmca' }
    }
    const result = await source.enrich(project, now)
    assert.deepEqual(result, {
      ...project,
      metadata: { commercial: true, github_unavailable: 'not_found' }
    })
    assert.notEqual(result, project)
    assert.notEqual(result.metadata, project.metadata)
    assert.deepEqual(project.metadata, {
      commercial: true,
      github_block_reason: 'dmca'
    })
    assert.equal(result.github_url, undefined)
    assert.equal(result.commit_count, undefined)
    assert.equal(result.contributor_count, undefined)
    assert.equal(result.projectrank, undefined)
    const second = await source.enrich(
      { ...project, name: 'another', star_count: 11 },
      now
    )
    assert.equal(second.star_count, 11)
    assert.equal(second.metadata?.github_unavailable, 'not_found')
    assert.equal(calls, 1)
    assert.deepEqual(warnings, [
      'GitHub repository unavailable to current credentials: owner/repo (not_found)',
      'GitHub repository unavailable to current credentials: owner/repo (not_found)'
    ])
  }
})

test('next query can recover GitHub availability and successful merges clear only owned status', async () => {
  let calls = 0
  let available = false
  const base = fake(repository({ isArchived: true }))
  const source = provider({
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      return available ? base(input, init) : Response.json(notFoundEnvelope)
    }
  })
  const project: Project = {
    name: 'repo',
    github_id: 'owner/repo',
    metadata: { commercial: true }
  }
  const missing = await source.enrich(project, now)
  available = true
  assert.equal(
    (await source.enrich(missing, now)).metadata?.github_unavailable,
    'not_found'
  )
  assert.equal(calls, 1)
  const recovered = await source.enrich(
    missing,
    new Date('2026-12-04T00:00:00Z')
  )
  assert.equal(calls, 4)
  assert.equal(Object.hasOwn(recovered.metadata!, 'github_unavailable'), false)
  assert.equal(recovered.metadata?.commercial, true)
  assert.equal(recovered.commit_count, 12)
  assert.equal(recovered.recent_commit_count, 0)
  assert.equal(recovered.archived, true)
  assert.equal(missing.metadata?.github_unavailable, 'not_found')
  const unarchived = await provider({
    fetch: fake(repository({ isArchived: false }))
  }).enrich(missing, now)
  assert.equal(unarchived.archived, false)
  assert.equal(unarchived.metadata?.github_unavailable, undefined)
})

test('ambiguous NOT_FOUND envelopes remain strict failures without domain status or alternates', async () => {
  for (const envelope of [
    { data: { repository: null } },
    { data: { repository: null }, errors: [] },
    { errors: [{ type: 'NOT_FOUND' }] },
    { data: { repository: repository() }, errors: [{ type: 'NOT_FOUND' }] },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND' }, { type: 'NOT_FOUND' }]
    },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'issues'] }]
    },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND', path: ['viewer'] }]
    },
    { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: null }] },
    { data: { repository: null }, errors: [{ type: 'FORBIDDEN' }] },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND' }, { type: 'RATE_LIMITED' }]
    },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND' }, { type: 'RESOURCE_LIMITS_EXCEEDED' }]
    },
    {
      data: { repository: null },
      errors: [{ type: 'NOT_FOUND' }, { type: 'UNRECOGNIZED' }]
    }
  ]) {
    let calls = 0
    const project = { name: 'manual', github_id: 'owner/repo', star_count: 7 }
    await assert.rejects(
      provider({
        fetch: async (_input, init) => {
          init?.signal?.throwIfAborted()
          calls++
          return Response.json(envelope)
        }
      }).enrich(project, now),
      /GitHub/
    )
    assert.equal(calls, 1)
    assert.deepEqual(project, {
      name: 'manual',
      github_id: 'owner/repo',
      star_count: 7
    })
  }
})

test('NOT_FOUND-shaped bodies on auth/rate/endpoint HTTP failures are not repository domain states', async () => {
  for (const status of [401, 403, 404, 429]) {
    let calls = 0
    await assert.rejects(
      provider({
        fetch: async (_input, init) => {
          init?.signal?.throwIfAborted()
          calls++
          return Response.json(notFoundEnvelope, { status })
        }
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      (error) => {
        assert.match(String(error), new RegExp(`HTTP ${status}`))
        assert.doesNotMatch(String(error), /secret-unavailable-message/)
        return true
      }
    )
    assert.equal(calls, 1)
  }
})

const blockedEnvelope = {
  message: 'Repository access blocked',
  block: {
    reason: 'dmca',
    created_at: '2026-01-01',
    html_url: 'https://secret.evil/legal'
  }
}

test('confirmed repository HTTP451 preserves safe blocked reason without metrics, tails or archive inference', async () => {
  for (const [reason, expected] of [
    ['dmca', 'dmca'],
    ['tos', 'tos'],
    ['legal', 'legal'],
    [undefined, 'legal'],
    ['secret-policy', 'other']
  ]) {
    let calls = 0
    const warnings: string[] = []
    const source = new GitHubProvider('', {
      retries: 0,
      warn: (message) => warnings.push(message),
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        assert.equal(new URL(String(input)).pathname, '/repos/owner/repo')
        return Response.json(
          {
            ...blockedEnvelope,
            block:
              reason === undefined ? {} : { ...blockedEnvelope.block, reason }
          },
          { status: 451 }
        )
      }
    })
    const project = {
      name: 'manual',
      github_id: 'owner/repo',
      archived: false,
      star_count: 7
    }
    const result = await source.enrich(project, now)
    assert.equal(result.metadata?.github_unavailable, 'blocked')
    assert.equal(result.metadata?.github_block_reason, expected)
    assert.equal(result.archived, false)
    assert.equal(result.star_count, 7)
    assert.equal(result.commit_count, undefined)
    assert.equal(result.projectrank, undefined)
    assert.equal(result.github_url, undefined)
    await source.enrich(project, now)
    assert.equal(calls, 1)
    assert.ok(
      warnings.every(
        (warning) =>
          warning ===
          `GitHub repository unavailable to current credentials: owner/repo (blocked: ${expected})`
      )
    )
    assert.doesNotMatch(warnings.join(' '), /secret|html_url|2026-01-01/)
    assert.deepEqual(project, {
      name: 'manual',
      github_id: 'owner/repo',
      archived: false,
      star_count: 7
    })
    const recovered = await new GitHubProvider('', {
      retries: 0,
      fetch: rest([])
    }).enrich(result, now)
    assert.equal(recovered.metadata?.github_unavailable, undefined)
    assert.equal(recovered.metadata?.github_block_reason, undefined)
    assert.equal(recovered.commit_count, 0)
  }
})

test('unproven HTTP451, generic403 and quota markers remain fatal, not blocked domain states', async () => {
  const cases: {
    status: number
    body: unknown
    headers: Record<string, string>
  }[] = [
    { status: 451, body: {}, headers: {} },
    {
      status: 451,
      body: { message: 'Repository access blocked', block: null },
      headers: {}
    },
    {
      status: 451,
      body: { message: 'Repository access blocked', block: { reason: 7 } },
      headers: {}
    },
    {
      status: 451,
      body: { message: 'API unavailable', block: { reason: 'dmca' } },
      headers: {}
    },
    { status: 403, body: blockedEnvelope, headers: {} },
    {
      status: 451,
      body: blockedEnvelope,
      headers: { 'x-ratelimit-remaining': '0' }
    },
    { status: 451, body: blockedEnvelope, headers: { 'retry-after': '1' } },
    {
      status: 451,
      body: { ...blockedEnvelope, errors: [{ type: 'RATE_LIMITED' }] },
      headers: {}
    }
  ]
  for (const { status, body, headers } of cases) {
    let calls = 0
    await assert.rejects(
      new GitHubProvider('', {
        retries: 0,
        fetch: async (_input, init) => {
          init?.signal?.throwIfAborted()
          calls++
          return Response.json(body, { status, headers })
        }
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      /GitHub.*HTTP (403|451)/
    )
    assert.equal(calls, 1)
  }
  let calls = 0
  const base = fake()
  await assert.rejects(
    provider({
      fetch: async (input, init) => {
        init?.signal?.throwIfAborted()
        calls++
        if (new URL(String(input)).pathname.endsWith('/contributors'))
          return Response.json(blockedEnvelope, { status: 451 })
        return base(input, init)
      }
    }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
    /GitHub.*HTTP 451/
  )
  assert.equal(calls, 3)
})

test('critical REST404 with standard repository proof returns cached copied NOT_FOUND state', async () => {
  let calls = 0
  const project: Project = {
    name: 'manual',
    github_id: 'owner/repo',
    star_count: 7,
    metadata: { github_block_reason: 'dmca' }
  }
  const source = new GitHubProvider('', {
    retries: 0,
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      calls++
      assert.equal(new URL(String(input)).pathname, '/repos/owner/repo')
      return Response.json({ message: 'Not Found' }, { status: 404 })
    }
  })
  const result = await source.enrich(project, now)
  assert.deepEqual(result, {
    ...project,
    metadata: { github_unavailable: 'not_found' }
  })
  assert.equal(result.github_url, undefined)
  assert.equal(result.commit_count, undefined)
  assert.equal(result.projectrank, undefined)
  await source.enrich(project, now)
  assert.equal(calls, 1)
  assert.deepEqual(project.metadata, { github_block_reason: 'dmca' })
})

test('counterfeit REST404, GraphQL404 and contributor404 are not repository domain states', async () => {
  const cases: { body: unknown; headers: Record<string, string> }[] = [
    { body: {}, headers: {} },
    { body: { message: 'not found' }, headers: {} },
    { body: { message: 'secret-body' }, headers: {} },
    {
      body: { message: 'Not Found', errors: [{ type: 'RATE_LIMITED' }] },
      headers: {}
    },
    {
      body: { message: 'Not Found' },
      headers: { 'x-ratelimit-remaining': '0' }
    },
    { body: { message: 'Not Found' }, headers: { 'retry-after': '1' } }
  ]
  for (const { body, headers } of cases) {
    let calls = 0
    await assert.rejects(
      new GitHubProvider('', {
        retries: 0,
        fetch: async (_input, init) => {
          init?.signal?.throwIfAborted()
          calls++
          return Response.json(body, { status: 404, headers })
        }
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      (error) => {
        assert.match(String(error), /HTTP 404/)
        assert.doesNotMatch(String(error), /secret-body/)
        return true
      }
    )
    assert.equal(calls, 1)
  }
  for (const graphql of [true, false]) {
    const base = fake()
    await assert.rejects(
      provider({
        fetch: async (input, init) => {
          init?.signal?.throwIfAborted()
          if (
            graphql ||
            new URL(String(input)).pathname.endsWith('/contributors')
          )
            return Response.json({ message: 'Not Found' }, { status: 404 })
          return base(input, init)
        }
      }).enrich({ name: 'repo', github_id: 'owner/repo' }, now),
      /HTTP 404/
    )
  }
})

test('optional license404 retains existing no-evidence behavior without quarantining repository', async () => {
  const base = fake(repository({ licenseInfo: { spdxId: 'NOASSERTION' } }))
  const result = await provider({
    fetch: async (input, init) => {
      init?.signal?.throwIfAborted()
      if (new URL(String(input)).pathname.endsWith('/license'))
        return Response.json({ message: 'Not Found' }, { status: 404 })
      return base(input, init)
    }
  }).enrich({ name: 'repo', github_id: 'owner/repo' }, now)
  assert.equal(result.license, 'NOASSERTION')
  assert.equal(result.license_url, undefined)
  assert.equal(result.metadata?.github_unavailable, undefined)
  assert.equal(result.commit_count, 12)
})
