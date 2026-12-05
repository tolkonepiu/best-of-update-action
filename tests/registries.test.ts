import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { syncBuiltinESMExports } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import {
  createProviderContext,
  providerDefinitions
} from '../src/providers/index.ts'
import type { Dependencies } from '../src/http.ts'
import type { Project } from '../src/model.ts'
import { defaultConfig } from '../src/config.ts'
import { renderList } from '../src/render.ts'
import { pypiDefinition } from '../src/providers/pypi.ts'

async function enrichPackages(
  project: Project,
  now: Date,
  deps: Dependencies = {}
): Promise<Project> {
  const context = createProviderContext('', deps, now)
  for (const provider of providerDefinitions) {
    if (
      provider.id !== 'github' &&
      provider.enrich &&
      provider.presentation.select(project).id
    )
      project = await provider.enrich(project, context)
  }
  return project
}

const now = new Date('2026-12-03T00:00:00Z')
function virtualTime(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: now.getTime() })
  syncBuiltinESMExports()
  t.mock.method(performance, 'now', () => Date.now())
  t.after(() => {
    t.mock.timers.reset()
    syncBuiltinESMExports()
  })
}

async function tick(t: TestContext, ms: number) {
  await setImmediate()
  t.mock.timers.tick(ms)
  await setImmediate()
}

test('definitions expose deterministic collection order and shared ID selection', () => {
  const providers = providerDefinitions
  assert.deepEqual(
    providers.map((provider) => provider.id),
    ['github', 'npm', 'pypi', 'dockerhub']
  )
  assert.equal(
    providers.every(
      (provider) =>
        Boolean(
          provider.presentation.select({
            github_id: 'example/manual',
            name: 'manual'
          }).id
        ) ===
        (provider.id === 'github')
    ),
    true
  )
  assert.deepEqual(
    providers
      .filter(
        (provider) =>
          provider.presentation.select({
            github_id: 'example/npm',
            name: 'npm',
            npm_id: 'test'
          }).id
      )
      .map((provider) => provider.id),
    ['github', 'npm']
  )
})

test('provider context shares run-local HTTP and GitHub state without global caches', () => {
  const first = createProviderContext('', {}, now)
  const second = createProviderContext('', {}, now)
  assert.equal(first.now, now)
  assert.notEqual(first.http, second.http)
  assert.notEqual(first.github, second.github)
})
test('scoped npm ID encoded at fixed origins; package license never overrides GitHub', async () => {
  const urls: string[] = []
  const p = await enrichPackages(
    {
      name: 'test',
      github_id: 'owner/repo',
      npm_id: '@scope/a.b',
      monthly_downloads: 7
    },
    now,
    {
      fetch: async (input) => {
        urls.push(String(input))
        return Response.json(
          String(input).includes('downloads')
            ? { downloads: 0 }
            : { name: 'test', description: 'long description', license: 'MIT' }
        )
      }
    }
  )
  assert.equal(p.license, undefined)
  assert.equal(p.npm_monthly_downloads, 0)
  assert.equal(p.monthly_downloads, 7)
  assert.equal(urls[0], 'https://registry.npmjs.org/%40scope%2Fa.b')
  assert.equal(
    urls[1],
    'https://api.npmjs.org/downloads/point/last-month/%40scope%2Fa.b'
  )
})

for (const source of ['npm', 'pypi', 'dockerhub'] as const) {
  test(`${source} ignores remote description/homepage/license and preserves project metadata`, async () => {
    for (const fields of [
      { homepage: 'https://registry.example.org', license: 'Apache-2.0' },
      { homepage: {}, license: ['unused'] }
    ]) {
      const description =
        typeof fields.homepage === 'string'
          ? 'Ignored registry description'
          : { unused: 'malformed description' }
      const info = {
        ...fields,
        name: 'test',
        description,
        summary: description,
        home_page: fields.homepage,
        license_expression: fields.license
      }
      const payload = {
        npm: {
          ...info,
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': info }
        },
        pypi: { info },
        dockerhub: info
      }[source]
      for (const githubMetadata of [
        {},
        { description: 'Manual' },
        {
          description: 'GitHub',
          homepage: 'https://github-homepage.example.org',
          license: 'MIT',
          license_url: 'https://github.com/example/test/blob/main/LICENSE'
        }
      ]) {
        const project: Project = {
          github_id: 'example/test',
          [`${source}_id`]: 'test',
          ...githubMetadata
        }
        const original = structuredClone(project)
        const result = await enrichPackages(project, now, {
          fetch: async (input) => {
            const url = String(input)
            assert.ok(!url.startsWith('https://pypi.org/pypi/'))
            if (url.includes('/downloads/'))
              return Response.json({ downloads: 0 })
            if (url.includes('pypistats'))
              return Response.json({ data: { last_month: 0 } })
            return Response.json(payload)
          }
        })
        assert.equal(result.homepage, project.homepage)
        assert.equal(result.license, project.license)
        assert.equal(result.license_url, project.license_url)
        assert.equal(result.description, project.description)
        assert.deepEqual(project, original)
      }
    }
  })
}

for (const [id, normalized] of [
  ['Django', 'django'],
  ['Foo__bar.BAZ', 'foo-bar-baz'],
  ['Foo-_.BAR', 'foo-bar']
]) {
  test(`PyPI Stats normalizes ${id} without changing project identity`, async () => {
    const urls: string[] = []
    const warnings: string[] = []
    const project: Project = {
      name: id,
      github_id: `example/${id}`,
      pypi_id: id,
      pypi_monthly_downloads: 2,
      monthly_downloads: 7,
      metadata: { monthly_download_sources: { pypi: 2 } }
    }
    const original = structuredClone(project)
    const result = await enrichPackages(project, now, {
      warn: (message) => warnings.push(message),
      fetch: async (input) => {
        const url = String(input)
        urls.push(url)
        if (url === `https://pypistats.org/api/packages/${normalized}/recent`)
          return Response.json({ data: { last_month: 20 } })
        return new Response(null, { status: 404 })
      }
    })
    assert.deepEqual(urls, [
      `https://pypistats.org/api/packages/${normalized}/recent`
    ])
    assert.equal(result.pypi_id, id)
    assert.equal(result.pypi_monthly_downloads, 20)
    assert.equal(result.monthly_downloads, 25)
    assert.deepEqual(warnings, [])
    assert.deepEqual(project, original)
  })
}

test('source accumulation adds once and retains manual base across repeat enrichment', async () => {
  const deps: Dependencies = {
    fetch: async (input) => {
      const url = String(input)
      if (url.includes('npmjs.org/downloads'))
        return Response.json({ downloads: 30 })
      if (url.includes('registry.npmjs'))
        return Response.json({ name: 'test', license: 'MIT' })
      if (url.includes('pypistats'))
        return Response.json({ data: { last_month: 20 } })
      throw new Error(`Unexpected registry request: ${url}`)
    }
  }
  const first = await enrichPackages(
    {
      name: 'test',
      github_id: 'example/test',
      npm_id: 'test',
      pypi_id: 'test',
      monthly_downloads: 10
    },
    now,
    deps
  )
  assert.equal(first.monthly_downloads, 60)
  assert.equal(first.license, undefined)
  assert.equal((await enrichPackages(first, now, deps)).monthly_downloads, 60)
})

test('Docker age averages and stars preserve dates', async () => {
  const p = await enrichPackages(
    {
      name: 'test',
      github_id: 'example/test',
      dockerhub_id: 'test'
    },
    now,
    {
      fetch: async (input) => {
        const url = String(input)
        if (url.includes('docker'))
          return Response.json({
            date_registered: '2026-09-03',
            last_updated: '2026-11-01',
            star_count: 3,
            pull_count: 60
          })
        throw new Error(`Unexpected registry request: ${url}`)
      }
    }
  )
  assert.equal(p.monthly_downloads, 20)
  assert.equal(p.created_at, '2026-09-03')
  assert.equal(p.updated_at, '2026-11-01')
  assert.equal(p.dockerhub_latest_release_published_at, '2026-11-01')
  assert.equal(p.star_count, 3)
})

test('npm renders canonical encoded links and preserves manual URLs', async () => {
  for (const manual of [undefined, 'https://example.org/manual']) {
    const project: Project = {
      name: 'npm',
      github_id: 'example/npm',
      npm_id: '@scope/pkg',
      npm_url: manual
    }
    const result = await enrichPackages(project, now, {
      fetch: async (input) =>
        Response.json(
          String(input).includes('/downloads/')
            ? { downloads: 0 }
            : { name: 'pkg' }
        )
    })
    const expected = manual ?? 'https://www.npmjs.com/package/%40scope%2Fpkg'
    assert.equal(result.npm_url, expected)
    assert.equal(project.npm_url, manual)
    const output = renderList(
      {
        projects: [],
        categories: [],
        labels: [],
        configuration: defaultConfig
      },
      [result],
      { now }
    )
    assert.ok(output.includes(`[npm](${expected})`), output)
  }
})

test('optional 404 warns without erasing measured/manual data', async () => {
  const warnings: string[] = []
  const p = await enrichPackages(
    {
      name: 'test',
      github_id: 'example/test',
      npm_id: 'test',
      monthly_downloads: 123,
      npm_monthly_downloads: 12
    },
    now,
    {
      warn: (message) => warnings.push(message),
      fetch: async () => new Response(null, { status: 404 })
    }
  )
  assert.equal(p.monthly_downloads, 123)
  assert.equal(p.npm_monthly_downloads, 12)
  assert.equal(warnings.length, 2)
})

test('429 bounded retries respect Retry-After then fail closed', async (t) => {
  virtualTime(t)
  let calls = 0
  const rejected = assert.rejects(
    enrichPackages(
      { github_id: 'example/test', name: 'test', npm_id: 'test' },
      now,
      {
        retries: 1,
        fetch: async () => {
          calls++
          return new Response(null, {
            status: 429,
            headers: { 'retry-after': '0' }
          })
        }
      }
    ),
    /429/
  )
  await tick(t, 1000)
  await rejected
  assert.equal(calls, 2)
})

for (const registry of ['npm', 'pypi']) {
  test(`${registry} 429 recovery uses fresh metrics instead of zero or old values`, async (t) => {
    virtualTime(t)
    const attempts = new Map<string, number>()
    const project: Project = {
      github_id: 'example/test',
      name: 'test',
      monthly_downloads: 5
    }
    if (registry === 'npm') project.npm_id = 'test'
    if (registry === 'pypi') project.pypi_id = 'test'
    const pending = enrichPackages(project, now, {
      fetch: async (input) => {
        const url = String(input)
        const attempt = (attempts.get(url) ?? 0) + 1
        attempts.set(url, attempt)
        if (attempt === 1)
          return new Response(null, {
            status: 429,
            headers: {
              'retry-after': '0',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Date.now() / 1000 + 2)
            }
          })
        if (url.includes('pypistats'))
          return Response.json({ data: { last_month: 20 } })
        if (url.includes('/downloads/')) return Response.json({ downloads: 20 })
        return Response.json({ name: 'test' })
      }
    })
    await tick(t, 2000)
    if (registry === 'npm') await tick(t, 2000)
    const result = await pending
    assert.equal(result.monthly_downloads, 25)
    assert.ok([...attempts.values()].every((attempt) => attempt === 2))
  })
}

test('PyPI Stats recovery and consecutive packages retain per-attempt pacing', async (t) => {
  virtualTime(t)
  const starts: number[] = []
  const context = createProviderContext(
    '',
    {
      fetch: async () => {
        starts.push(Date.now())
        return starts.length === 1
          ? new Response(null, { status: 429, headers: { 'retry-after': '0' } })
          : Response.json({ data: { last_month: 20 } })
      }
    },
    now
  )
  assert.ok(pypiDefinition.enrich)
  const first = pypiDefinition.enrich(
    { github_id: 'example/first', pypi_id: 'first', monthly_downloads: 999 },
    context
  )
  const second = pypiDefinition.enrich(
    { github_id: 'example/second', pypi_id: 'second' },
    context
  )
  await tick(t, 1000)
  assert.equal(starts.length, 1)
  await tick(t, 100)
  await tick(t, 1100)
  const results = await Promise.all([first, second])
  assert.deepEqual(
    starts.map((start) => start - starts[0]),
    [0, 1100, 2200]
  )
  assert.deepEqual(
    results.map((project) => project.pypi_monthly_downloads),
    [20, 20]
  )
  assert.equal(results[1].monthly_downloads, 20)
})

test('PyPI Stats exhausted retries stay fatal instead of publishing zero', async (t) => {
  virtualTime(t)
  let calls = 0
  const rejected = assert.rejects(
    enrichPackages(
      {
        github_id: 'example/test',
        pypi_id: 'test',
        pypi_monthly_downloads: 99
      },
      now,
      {
        fetch: async () => {
          calls++
          return new Response(null, {
            status: 429,
            headers: { 'retry-after': '0' }
          })
        }
      }
    ),
    /Metadata HTTP 429/
  )
  await tick(t, 1000)
  assert.equal(calls, 1)
  await tick(t, 100)
  await tick(t, 2000)
  await rejected
  assert.equal(calls, 3)
})

test('registry timeout propagates and arbitrary URLs are rejected before request', async () => {
  await assert.rejects(
    enrichPackages(
      {
        github_id: 'example/test',
        name: 'test',
        npm_id: 'https://evil.org/a'
      },
      now
    ),
    /Invalid/
  )
  await assert.rejects(
    enrichPackages(
      { github_id: 'example/test', name: 'test', npm_id: 'test' },
      now,
      {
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
      }
    ),
    /Metadata request failed/
  )
})

test('HTTP 200 null, array, garbage and invalid download metrics fail closed', async () => {
  for (const body of [null, [], {}, { garbage: true }]) {
    for (const source of ['dockerhub', 'npm']) {
      await assert.rejects(
        enrichPackages(
          { github_id: 'example/test', name: 'test', [`${source}_id`]: 'test' },
          now,
          {
            fetch: async () => Response.json(body)
          }
        ),
        /Invalid/
      )
    }
  }
  for (const body of [
    { garbage: true },
    { downloads: '100' },
    { downloads: -1 },
    { downloads: null }
  ]) {
    await assert.rejects(
      enrichPackages(
        { github_id: 'example/test', name: 'test', npm_id: 'test' },
        now,
        {
          fetch: async (input) =>
            Response.json(
              String(input).includes('/downloads/') ? body : { name: 'test' }
            )
        }
      ),
      /Invalid registry/
    )
  }
})

test('explicit npm IDs keep accepting registry metadata without a name', async () => {
  const result = await enrichPackages(
    { github_id: 'example/test', npm_id: 'test' },
    now,
    {
      fetch: async (input) =>
        Response.json(
          String(input).includes('/downloads/')
            ? { downloads: 12 }
            : { 'dist-tags': {} }
        )
    }
  )
  assert.equal(result.npm_id, 'test')
  assert.equal(result.npm_monthly_downloads, 12)
})

test('npm validates consumed timestamps and ignores versions and descriptions', async () => {
  const info = {
    name: 'test',
    'dist-tags': { latest: '2.0.0' },
    versions: {
      '1.0.0': { license: ['legacy', 'array'], homepage: {} },
      '2.0.0': { description: 'Current package metadata', license: 'MIT' }
    },
    time: {
      created: '2025-01-01',
      modified: '2026-01-01',
      '2.0.0': '2026-01-01',
      '1.0.0': { unused: 'legacy timestamp shape' }
    }
  }
  const deps: Dependencies = {
    fetch: async (input) =>
      Response.json(
        String(input).includes('/downloads/') ? { downloads: 0 } : info
      )
  }
  const p = await enrichPackages(
    { github_id: 'example/test', name: 'test', npm_id: 'test' },
    now,
    deps
  )
  assert.equal(p.description, undefined)
  assert.equal(p.license, undefined)
  assert.equal(p.created_at, '2025-01-01')
  assert.equal(p.updated_at, '2026-01-01')
  assert.equal(p.npm_latest_release_published_at, '2026-01-01')
  for (const time of [
    { ...info.time, created: 'yesterday' },
    { ...info.time, modified: {} },
    { ...info.time, '2.0.0': ['invalid selected timestamp'] }
  ]) {
    await assert.rejects(
      enrichPackages(
        { github_id: 'example/test', name: 'test', npm_id: 'test' },
        now,
        { fetch: async () => Response.json({ ...info, time }) }
      ),
      /Invalid registry npm timestamp/
    )
  }
  const ignored = await enrichPackages(
    { github_id: 'example/test', npm_id: 'test', description: 'Short' },
    now,
    {
      fetch: async (input) =>
        Response.json(
          String(input).includes('/downloads/')
            ? { downloads: 0 }
            : {
                ...info,
                versions: 'unused malformed versions',
                description: {}
              }
        )
    }
  )
  assert.equal(ignored.description, 'Short')
  assert.equal(ignored.npm_latest_release_published_at, '2026-01-01')
})

test('Docker stars and monthly contributions stay sourcewise idempotent', async () => {
  const deps: Dependencies = {
    fetch: async () =>
      Response.json({
        name: 'test',
        date_registered: '2026-09-03',
        star_count: 3,
        pull_count: 60
      })
  }
  const first = await enrichPackages(
    {
      name: 'test',
      github_id: 'example/test',
      dockerhub_id: 'test',
      star_count: 7,
      monthly_downloads: 10
    },
    now,
    deps
  )
  assert.equal(first.star_count, 10)
  assert.equal(first.monthly_downloads, 30)
  const second = await enrichPackages(first, now, deps)
  assert.equal(second.star_count, 10)
  assert.equal(second.monthly_downloads, 30)
  assert.equal(second.metadata?.dockerhub_star_contribution, 3)
})

test('npm IDs that are not valid package names are rejected before any request', async () => {
  for (const npm_id of [
    '..',
    '@scope/..',
    'a"b',
    'a b',
    '@scope/a/b',
    '.hidden',
    'package\n',
    'package\r',
    'package\r\n'
  ]) {
    let calls = 0
    await assert.rejects(
      enrichPackages({ github_id: 'example/test', name: 'test', npm_id }, now, {
        fetch: async () => {
          calls++
          return Response.json({})
        }
      }),
      /Invalid npm ID/
    )
    assert.equal(calls, 0)
  }
})
