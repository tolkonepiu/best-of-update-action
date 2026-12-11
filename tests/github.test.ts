import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { defaultConfig } from '../src/document/configuration.ts'
import { parseDocument } from '../src/document/parse.ts'
import { GitHubClient } from '../src/providers/github/client.ts'
import { createProviderContext } from '../src/providers/index.ts'
import {
  licensePresentation,
  normalizeLicense
} from '../src/ranking/licenses.ts'
import { prepareProjects } from '../src/ranking/projects.ts'
import type { Dependencies } from '../src/shared/http.ts'
import type { Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
const project: Project = { name: 'repo', github_id: 'owner/repo' }
const overflow =
  'The history or contributor list is too large to list contributors for this repository via the API.'
const committedDate = '2026-11-25T00:00:00Z'
function repository(extra: Record<string, unknown> = {}) {
  return {
    id: 'R_repo',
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
      target: { committedDate }
    },
    releases: { totalCount: 2 },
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
    releases?: unknown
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
        variables: { owner: string; repo: string; since?: string }
      }
      assert.match(
        body.query,
        /packageJson:object\(expression:"HEAD:package\.json"\)\{__typename \.\.\. on Blob\{text\}\}/
      )
      assert.match(
        body.query,
        /pyprojectToml:object\(expression:"HEAD:pyproject\.toml"\)\{__typename \.\.\. on Blob\{text\}\}/
      )
      assert.doesNotMatch(body.query, /history|releaseAssets/)
      assert.equal(body.variables.since, undefined)
      return Response.json({
        data: {
          repository: repo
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
    if (url.pathname.endsWith('/releases'))
      return Response.json(options.releases ?? restReleases)
    if (url.pathname.endsWith('/commits')) {
      assert.equal(url.searchParams.get('per_page'), '1')
      if (url.searchParams.has('since'))
        assert.equal(url.searchParams.get('since'), '2026-09-04T00:00:00.000Z')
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
    throw new Error(`Unexpected fixture request ${url.pathname}`)
  }
}
function provider(deps: Dependencies = {}, previous: readonly Project[] = []) {
  let time = 0
  return new GitHubClient(
    'private-token',
    { retries: 0, ...deps },
    {
      now: () => time,
      sleep: async (ms, signal) => {
        signal?.throwIfAborted()
        time += ms
      }
    },
    undefined,
    previous
  )
}

test('deterministic core and REST requests preserve maxima, zeros, licenses, rank inputs and per-repo caching without mutating callers', async () => {
  const calls: string[] = []
  const source = provider({ fetch: fixture({ calls }) })
  const input: Project = {
    ...project,
    star_count: 100,
    homepage: 'https://stale.example.org',
    license: 'Apache-2.0',
    license_url: 'https://stale.example.org/LICENSE',
    monthly_downloads: 10
  }
  const original = structuredClone(input)
  const result = await source.enrich(input, now)
  assert.equal(result.star_count, 100)
  assert.equal(result.homepage, 'https://example.org')
  assert.equal(result.description, 'Repository description')
  assert.equal(result.license, 'MIT')
  assert.equal(
    result.license_url,
    'https://github.com/owner/repo/blob/main/COPYING'
  )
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
  assert.equal(calls.length, 6)
  assert.equal(prepareProjects([result], defaultConfig, now)[0].projectrank, 14)
  assert.deepEqual(input, original)
})

test('a short YAML description wins over the GitHub description', async () => {
  const [configured] = parseDocument(
    'projects: [{github_id: owner/repo, description: CLI tool}]'
  ).projects
  const source = provider({ fetch: fixture() })
  assert.equal((await source.enrich(configured, now)).description, 'CLI tool')
})

test('blank YAML descriptions use the GitHub description', async () => {
  const source = provider({
    fetch: fixture({
      repo: repository({ description: '  Repository description \t' })
    })
  })
  for (const value of ['', "''", "'   '", 'null']) {
    const [configured] = parseDocument(
      `projects:\n  - github_id: owner/repo\n    description: ${value}`
    ).projects
    assert.equal(
      (await source.enrich(configured, now)).description,
      'Repository description'
    )
  }
})

test('missing and blank GitHub descriptions stay unset', async () => {
  for (const description of [null, '', ' \t ']) {
    const source = provider({
      fetch: fixture({ repo: repository({ description }) })
    })
    assert.equal((await source.enrich(project, now)).description, undefined)
  }
})

test('GitHub enrichment requires a token; no unauthenticated fallback', async () => {
  let calls = 0
  const source = new GitHubClient('', {
    fetch: async () => {
      calls++
      throw new Error('must not fetch')
    }
  })
  await assert.rejects(source.enrich(project, now), /requires a token/)
  assert.equal(calls, 0)
  assert.ok(createProviderContext('', {}, now))
})

test('actual license file evidence is cached, stale values are replaced, NOASSERTION remains unknown', async () => {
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
  assert.equal(
    explicit.license_url,
    'https://github.com/owner/repo/blob/main/COPYING'
  )
  assert.equal(explicit.license, 'NOASSERTION')
  assert.equal(calls.length, 6)
})

for (const [homepage, spdxId] of [
  [null, null],
  ['', ''],
  ['javascript:evil', ' \t '],
  ['https://user:pass@example.org', null]
] as const) {
  test(`GitHub clears stale homepage and license metadata when absent or unsafe: ${homepage}`, async () => {
    const calls: string[] = []
    const input: Project = {
      ...project,
      homepage: 'https://stale.example.org',
      license: 'MIT',
      license_url: 'https://stale.example.org/LICENSE'
    }
    const original = structuredClone(input)
    const result = await provider({
      fetch: fixture({
        repo: repository({
          homepageUrl: homepage,
          licenseInfo: spdxId === null ? null : { spdxId }
        }),
        calls,
        handle: (url) =>
          url.pathname.endsWith('/license')
            ? Response.json({ html_url: 'javascript:evil' })
            : undefined
      })
    }).enrich(input, now)
    assert.equal(result.homepage, undefined)
    assert.equal(result.license, undefined)
    assert.equal(result.license_url, undefined)
    assert.equal(result.github_url, 'https://github.com/owner/repo')
    assert.equal(calls.length, 6)
    assert.deepEqual(input, original)
  })
}

test('optional license 404 never quarantines a repository', async () => {
  const result = await provider({
    fetch: fixture({
      handle: (url) =>
        url.pathname.endsWith('/license')
          ? Response.json({ message: 'Not Found' }, { status: 404 })
          : undefined
    })
  }).enrich(
    { ...project, license_url: 'https://stale.example.org/LICENSE' },
    now
  )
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
    { errors: [{ message: 'Resource limits for this query exceeded.' }] },
    { errors: [{ type: 'RESOURCE_LIMITS_EXCEEDED' }] },
    { errors: [{ type: 'MAX_NODE_LIMIT_EXCEEDED' }] },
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
    { id: undefined },
    { id: '' },
    { id: ' ' },
    { watchers: { totalCount: '2' } },
    { createdAt: '{}' },
    { pushedAt: 'bad' },
    { openIssues: {} },
    { releases: null },
    { releases: {} },
    { releases: { totalCount: -1, nodes: [] } },
    { defaultBranchRef: undefined },
    { licenseInfo: undefined },
    { licenseInfo: { spdxId: {} } },
    { description: {} },
    { homepageUrl: {} },
    { packageJson: {} },
    { packageJson: { __typename: 1 } },
    { pyprojectToml: 'secret-body' },
    { pyprojectToml: { __typename: 'secret-body' } },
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
    [null],
    [{}],
    [{ assets: [null] }],
    [{ assets: [{}] }]
  ]) {
    const result = await provider({
      fetch: fixture({
        repo: repository({
          defaultBranchRef: null,
          releases: { totalCount: 1 }
        }),
        releases
      })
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
  const calls: string[] = []
  const result = await provider({
    fetch: fixture({
      repo: repository({ releases: { totalCount: 0 } }),
      calls,
      handle: (url) => {
        assert.ok(!url.pathname.endsWith('/releases'))
        return undefined
      }
    })
  }).enrich(project, now)
  assert.equal(result.github_release_downloads, 0)
  assert.equal(result.monthly_downloads, undefined)
  assert.equal(result.release_count, 0)
  assert.equal(calls.length, 5)
})

function release(
  publishedAt: string | null,
  counts: number[],
  extra: Record<string, unknown> = {}
) {
  return {
    published_at: publishedAt,
    draft: false,
    prerelease: false,
    assets: counts.map((download_count) => ({ download_count })),
    ...extra
  }
}

test('release downloads average only published non-draft assets in the last six calendar months', async () => {
  const nodes = [
    release('2026-06-02T23:59:59Z', [6000]),
    release('2026-06-03T00:00:00Z', [60]),
    release('2026-09-03T00:00:00Z', [60]),
    release('2026-11-03T00:00:00Z', [60], { prerelease: true }),
    release('2026-10-03T00:00:00Z', [600], { draft: true }),
    release('2026-12-03T00:00:01Z', [600]),
    release(null, [600])
  ]
  const result = await provider({
    fetch: fixture({
      repo: repository({ releases: { totalCount: nodes.length } }),
      releases: nodes
    })
  }).enrich(project, now)
  assert.equal(result.github_release_downloads, 7980)
  assert.equal(result.monthly_downloads, 30)
  assert.equal(result.metadata?.monthly_download_sources?.github, 30)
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
    defaultBranchRef: null,
    releases: { totalCount: nodes.length }
  })
  const result = await provider({
    fetch: fixture({
      repo,
      releases: nodes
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
          releases: { totalCount: nodes.length }
        }),
        releases: nodes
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
          releases: { totalCount: 1 }
        }),
        releases: [incomplete ? null : release('2026-01-03', [600])]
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
        releases: { totalCount: 0 }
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

test('root registry discovery uses cached manifests while preserving each project explicit IDs', async () => {
  const calls: string[] = []
  const warnings: string[] = []
  const registryCalls: string[] = []
  const githubFetch = fixture({
    calls,
    repo: repository({
      packageJson: {
        __typename: 'Blob',
        text: '{"name":"@scope/pkg","secret":"raw-manifest"}'
      },
      pyprojectToml: { __typename: 'Blob', text: '[project]\nname = "Foo_bar"' }
    })
  })
  const source = provider({
    warn: (message) => warnings.push(message),
    fetch: async (input, init) => {
      const url = String(input)
      if (url.startsWith('https://api.github.com/'))
        return githubFetch(input, init)
      registryCalls.push(url)
      assert.equal(new Headers(init?.headers).get('authorization'), null)
      return Response.json(
        url.includes('npmjs')
          ? { name: '@scope/pkg' }
          : { info: { name: 'foo-bar' } }
      )
    }
  })
  const explicit = { ...project, npm_id: 'secret-npm', pypi_id: 'secret-pypi' }
  const original = structuredClone(explicit)
  const first = await source.enrich(explicit, now)
  assert.equal(first.npm_id, explicit.npm_id)
  assert.equal(first.pypi_id, explicit.pypi_id)
  assert.deepEqual(explicit, original)
  assert.deepEqual(registryCalls, [])
  const count = calls.length
  const discovered = await source.enrich(
    { ...project, github_id: 'OWNER/REPO' },
    now
  )
  assert.equal(calls.length, count)
  assert.equal(discovered.npm_id, '@scope/pkg')
  assert.equal(discovered.pypi_id, 'foo-bar')
  assert.equal(
    (await source.enrich({ ...project, npm_id: 'manual' }, now)).npm_id,
    'manual'
  )
  assert.equal(
    (await source.enrich({ ...project, pypi_id: 'manual' }, now)).pypi_id,
    'manual'
  )
  assert.equal(registryCalls.length, 2)
  assert.deepEqual(warnings, [])
  assert.doesNotMatch(
    JSON.stringify(discovered),
    /raw-manifest|private-token|packageJson|pyprojectToml/
  )
})

test('explicit IDs bypass even malformed manifests without mutating callers', async () => {
  const input = { ...project, npm_id: 'manual-npm', pypi_id: 'Manual_PyPI' }
  const original = structuredClone(input)
  const result = await provider({
    fetch: fixture({
      repo: repository({
        packageJson: {
          __typename: 'Blob',
          text: '{private-token raw-manifest'
        },
        pyprojectToml: { __typename: 'Blob', text: '[invalid raw-manifest' }
      })
    })
  }).enrich(input, now)
  assert.equal(result.npm_id, input.npm_id)
  assert.equal(result.pypi_id, input.pypi_id)
  assert.deepEqual(input, original)
})

test('missing root manifests and non-Blob objects skip discovery; malformed supplied fields fail closed', async () => {
  for (const fields of [
    {},
    { packageJson: null, pyprojectToml: null },
    {
      packageJson: { __typename: 'Tree', text: '{"name":"ignored"}' },
      pyprojectToml: { __typename: 'Tree' }
    },
    {
      packageJson: { __typename: 'Blob' },
      pyprojectToml: { __typename: 'Blob', text: null }
    }
  ]) {
    const warnings: string[] = []
    const result = await provider({
      warn: (message) => warnings.push(message),
      fetch: fixture({ repo: repository(fields) })
    }).enrich(project, now)
    assert.equal(result.npm_id, undefined)
    assert.equal(result.pypi_id, undefined)
    assert.ok(!warnings.some((message) => /npm_id|pypi_id/.test(message)))
  }
  for (const fields of [
    { packageJson: {} },
    { packageJson: { __typename: 'secret-content' } },
    { pyprojectToml: false }
  ]) {
    await assert.rejects(
      provider({
        fetch: fixture({ repo: repository(fields) })
      }).enrich(project, now),
      (error) => {
        assert.match(String(error), /Invalid GitHub/)
        assert.doesNotMatch(String(error), /secret-content|private-token/)
        return true
      }
    )
  }
})

test('GraphQL release totals retain completeness evidence while REST can observe newer releases', async () => {
  const input = {
    ...project,
    github_release_downloads: 777,
    monthly_downloads: 55
  }
  const incomplete = await provider({
    fetch: fixture({ repo: repository({ releases: { totalCount: 3 } }) })
  }).enrich(input, now)
  assert.equal(incomplete.release_count, 3)
  assert.equal(incomplete.github_release_downloads, 777)
  assert.equal(incomplete.monthly_downloads, 55)
  const newer = await provider({
    fetch: fixture({ repo: repository({ releases: { totalCount: 1 } }) })
  }).enrich(project, now)
  assert.equal(newer.release_count, 2)
  assert.equal(newer.github_release_downloads, 120)
  assert.equal(newer.monthly_downloads, 30)
})

test('REST commit listings validate selected dates and shapes without merging partial data', async () => {
  for (const body of [
    {},
    [null],
    ['bad'],
    [{ commit: [] }],
    [{ commit: { committer: 'bad' } }],
    [{ commit: { committer: { date: 'bad' } } }],
    [{ commit: { committer: { date: 123 } } }]
  ]) {
    const input = { ...project, commit_count: 7 }
    await assert.rejects(
      provider({
        fetch: fixture({
          handle: (url) =>
            url.pathname.endsWith('/commits') ? Response.json(body) : undefined
        })
      }).enrich(input, now),
      /Invalid GitHub commits/
    )
    assert.equal(input.commit_count, 7)
  }
})

test('REST counts preserve zero, single entries, numeric totals and core commit date', async () => {
  const freshDate = '2026-12-02T00:00:00Z'
  for (const [body, headers, count] of [
    [[], {}, 0],
    [[{}], {}, 1],
    [[{}], link('/repos/owner/repo/commits', 1234, 'last'), 1234]
  ] as const) {
    const result = await provider({
      fetch: fixture({
        repo: repository({
          defaultBranchRef: { target: { committedDate: freshDate } }
        }),
        handle: (url) =>
          url.pathname.endsWith('/commits')
            ? Response.json(body, { headers })
            : undefined
      })
    }).enrich(project, now)
    assert.equal(result.commit_count, count)
    assert.equal(result.recent_commit_count, count)
    assert.equal(result.last_commit_pushed_at, freshDate)
  }
})

test('per_page=1 counts reject invalid or unproven pagination totals', async () => {
  for (const path of ['commits', 'contributors']) {
    for (const headers of [
      link(`/repos/owner/repo/${path}`, 2),
      ...['0', '-1', '1.5', 'bad', '9007199254740992'].map((page) => ({
        link: `<https://api.github.com/repos/owner/repo/${path}?page=${page}>; rel="last"`
      }))
    ]) {
      await assert.rejects(
        provider({
          fetch: fixture({
            handle: (url) =>
              url.pathname.endsWith(`/${path}`)
                ? Response.json([{}], { headers })
                : undefined
          })
        }).enrich(project, now),
        /GitHub.*pagination/
      )
    }
  }
})

for (const failure of [500, 502, 503, 504, 'transport', 'exhausted'] as const) {
  test(`default SDK retries ${failure} on the same operation before completing or rejecting atomically`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: now.getTime() })
    const calls: string[] = []
    let attempts = 0
    const input = { ...project, commit_count: 9, github_release_downloads: 777 }
    const before = structuredClone(input)
    const source = new GitHubClient(
      'private-token',
      {
        fetch: fixture({
          calls,
          handle: (url) => {
            if (
              !url.pathname.endsWith('/commits') ||
              !url.searchParams.has('since')
            )
              return undefined
            attempts++
            if (attempts > 1 && failure !== 'exhausted') return undefined
            if (failure === 'transport') throw new TypeError('fetch failed')
            return Response.json(
              { message: 'Unavailable' },
              {
                status: failure === 'exhausted' ? 503 : failure
              }
            )
          }
        })
      },
      {
        now: () => Date.now(),
        sleep: async (ms, signal) => {
          signal?.throwIfAborted()
          await new Promise<void>((resolve) => setTimeout(resolve, ms))
        }
      }
    )
    let done = false
    const pending = source.enrich(input, now)
    const checked =
      failure === 'exhausted'
        ? assert.rejects(pending, /GitHub commits request failed.*HTTP 503/)
        : pending.then((result) => {
            assert.equal(result.commit_count, 80)
            assert.equal(result.recent_commit_count, 16)
            assert.equal(result.github_release_downloads, 120)
            assert.equal(result.star_count, 64)
            assert.equal(result.contributor_count, 2)
            assert.equal(result.release_count, 2)
            assert.equal(result.closed_issue_count, 32)
            assert.equal(result.latest_stable_release_number, '2.0.0')
          })
    checked.then(
      () => {
        done = true
      },
      () => {
        done = true
      }
    )
    for (let i = 0; i < 1000 && !done; i++) {
      await setImmediate()
      t.mock.timers.tick(100)
    }
    assert.equal(done, true)
    await checked
    assert.equal(attempts, failure === 'exhausted' ? 4 : 2)
    assert.equal(calls.filter((call) => call === '/graphql').length, 1)
    assert.equal(calls.filter((call) => call.includes('/releases?')).length, 1)
    assert.equal(
      calls.filter((call) => call.endsWith('/commits?per_page=1')).length,
      1
    )
    assert.equal(
      calls.filter(
        (call) => call.includes('/commits?') && call.includes('since=')
      ).length,
      attempts
    )
    for (const route of ['license', 'contributors'])
      assert.equal(
        calls.filter((call) => call.includes(`/${route}`)).length,
        failure === 'exhausted' ? 0 : 1
      )
    assert.deepEqual(input, before)
  })
}

test('canonical identities route every followup without mutating the YAML identity or rank', async () => {
  for (const canonical of ['canonical/Repo', 'owner/Repo']) {
    const calls: string[] = []
    const repo = repository({ nameWithOwner: canonical })
    const result = await provider({
      fetch: fixture({ repo, calls })
    }).enrich(project, now)
    assert.equal(result.github_id, 'owner/repo')
    assert.equal(result.updated_github_id, canonical)
    assert.equal(result.github_url, 'https://github.com/owner/repo')
    assert.ok(
      calls
        .filter((call) => !call.startsWith('/graphql'))
        .every((call) => call.startsWith(`/repos/${canonical}/`))
    )
    assert.equal(result.commit_count, 80)
    assert.equal(result.monthly_downloads, 30)
  }
  for (const id of [
    'https://evil.org/a',
    'owner/../bad',
    'owner/repo/extra',
    ' canonical/Repo ',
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
  for (const nameWithOwner of [null, project.github_id]) {
    const result = await provider({
      fetch: fixture({ repo: repository({ nameWithOwner }) })
    }).enrich({ ...project, updated_github_id: 'stale/repo' }, now)
    assert.equal(result.updated_github_id, undefined)
  }
})

test('null branches skip commit routes; malformed core or later REST failures never merge partial data', async () => {
  for (const defaultBranchRef of [null, { target: null }]) {
    const calls: string[] = []
    const result = await provider({
      fetch: fixture({ repo: repository({ defaultBranchRef }), calls })
    }).enrich(project, now)
    assert.equal(result.commit_count, undefined)
    assert.ok(!calls.some((call) => call.includes('/commits')))
    assert.equal(calls.filter((call) => call === '/graphql').length, 1)
  }
  for (const target of ['core', 'releases', 'commits']) {
    const input = { ...project, star_count: 999 }
    const before = structuredClone(input)
    await assert.rejects(
      provider({
        fetch: fixture({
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
    assert.ok(!calls.some((call) => call.includes('/commits?per_page=100')))
  }
})

test('only exact observed contributor-overflow 403 becomes unknown; generic, quota, mixed and malformed remain fatal', async () => {
  const warnings: string[] = []
  const calls: string[] = []
  const result = await provider({
    warn: (message) => warnings.push(message),
    fetch: fixture({
      calls,
      handle: (url) => {
        if (url.pathname.endsWith('/contributors'))
          return Response.json({ message: overflow }, { status: 403 })
        return undefined
      }
    })
  }).enrich(project, now)
  assert.equal(result.contributor_count, undefined)
  assert.deepEqual(result.metadata?.github_contributors_overflow, {
    repository_id: 'R_repo',
    checked_at: now.toISOString()
  })
  assert.equal(result.metadata?.github_unavailable, undefined)
  assert.match(
    warnings[0],
    /contributor list too large.*recording the GitHub limit/
  )
  assert.ok(!calls.some((call) => call.includes('/commits?per_page=100')))
  for (const [status, body, headers] of [
    [403, { message: 'Forbidden' }, {}],
    [429, { message: overflow }, {}],
    [403, { message: overflow, errors: [{ type: 'FORBIDDEN' }] }, {}],
    [403, { message: `${overflow} extra` }, {}]
  ] as const) {
    const calls: string[] = []
    await assert.rejects(
      provider({
        fetch: fixture({
          calls,
          handle: (url) =>
            url.pathname.endsWith('/contributors')
              ? Response.json(body, { status, headers })
              : undefined
        })
      }).enrich(project, now),
      /GitHub/
    )
    assert.ok(!calls.some((call) => call.includes('/commits?per_page=100')))
  }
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

test('only prior-history overflow with matching node ID and a nonfuture age under 30 days skips contributors', async () => {
  const observation = { repository_id: 'R_repo', checked_at: now.toISOString() }
  for (const [repositoryId, offset, expected] of [
    ['R_repo', 1, 0],
    ['R_recreated', 1, 1],
    ['R_repo', -1, 1],
    ['R_repo', 30 * 86_400_000, 1]
  ] as const) {
    const calls: string[] = []
    const result = await provider(
      {
        fetch: fixture({
          calls,
          repo: repository({
            id: repositoryId,
            nameWithOwner: 'renamed/repo',
            defaultBranchRef: null
          })
        })
      },
      [
        {
          ...project,
          contributor_count: 999,
          metadata: { github_contributors_overflow: observation }
        }
      ]
    ).enrich(
      { ...project, contributor_count: 7 },
      new Date(now.getTime() + offset)
    )
    assert.equal(
      calls.filter((call) => call.includes('/contributors')).length,
      expected
    )
    assert.equal(result.contributor_count, 7)
    assert.deepEqual(
      result.metadata?.github_contributors_overflow,
      expected ? undefined : observation
    )
    assert.ok(
      calls.some((call) => call.startsWith('/repos/renamed/repo/license'))
    )
  }
  const calls: string[] = []
  const yamlState = {
    ...project,
    metadata: { github_contributors_overflow: observation }
  }
  const result = await provider({ fetch: fixture({ calls }) }).enrich(
    yamlState,
    now
  )
  assert.equal(result.contributor_count, 2)
  assert.equal(result.metadata?.github_contributors_overflow, undefined)
  assert.ok(calls.some((call) => call.includes('/contributors')))
})

test('exact GraphQL NOT_FOUND is cached as copied unavailable state with no tails; next collector can recover', async () => {
  let calls = 0
  const input = {
    ...project,
    star_count: 7,
    metadata: {
      github_block_reason: 'dmca' as const,
      github_contributors_overflow: {
        repository_id: 'R_repo',
        checked_at: now.toISOString()
      },
      commercial: true
    }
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
  assert.equal(result.metadata?.github_contributors_overflow, undefined)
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
  {
    const calls: string[] = []
    const repo = repository({ nameWithOwner: 'canonical/repo' })
    repo.releases.totalCount = 101
    const fetch = fixture({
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

test('release pagination that does not advance fails closed', async () => {
  for (const page of [1, 0]) {
    await assert.rejects(
      provider({
        fetch: fixture({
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
      fetch: fixture({
        repo: repository({ releases: { totalCount: 1 } }),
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
        fetch: fixture({
          handle: (url) =>
            url.pathname.endsWith('/releases')
              ? Response.json([{ assets }])
              : undefined
        })
      }).enrich(project, now),
      /Invalid GitHub releases/
    )
})

test('selected REST release dates, flags, counts and containers stay strict', async () => {
  for (const body of [
    {},
    [{ published_at: 'bad' }],
    [{ draft: 'false' }],
    [{ prerelease: 0 }],
    [{ assets: [{ download_count: '1' }] }],
    [{ assets: [{ download_count: 1.5 }] }],
    [{ tag_name: 1 }]
  ])
    await assert.rejects(
      provider({
        fetch: fixture({
          handle: (url) =>
            url.pathname.endsWith('/releases') ? Response.json(body) : undefined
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

test('GraphQL server and transport errors fail without fallback', async () => {
  const calls: string[] = []
  const warnings: string[] = []
  await assert.rejects(
    provider({
      warn: (message) => warnings.push(message),
      fetch: fixture({
        calls,
        handle: (url) =>
          url.pathname === '/graphql'
            ? Response.json({ message: 'Bad gateway' }, { status: 502 })
            : undefined
      })
    }).enrich(project, now),
    /HTTP 502/
  )
  assert.deepEqual(warnings, [])
  assert.equal(calls.filter((call) => call.startsWith('/graphql')).length, 1)
  const failure = new TypeError('fetch failed')
  await assert.rejects(
    provider({
      fetch: async () => {
        throw failure
      }
    }).enrich(project, now),
    (error: Error) =>
      /GitHub core metadata request failed for owner\/repo/.test(
        error.message
      ) && error.cause !== undefined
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
