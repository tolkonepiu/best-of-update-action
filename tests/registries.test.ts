import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createProviderContext,
  providerDefinitions
} from '../src/providers/index.ts'
import { parseDocument } from '../src/config.ts'
import { mavenDefinition } from '../src/providers/maven.ts'
import type { Dependencies } from '../src/http.ts'
import type { Project } from '../src/model.ts'
import { defaultConfig } from '../src/config.ts'
import { renderList } from '../src/render.ts'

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
test('definitions expose deterministic collection order and shared ID selection', () => {
  const providers = providerDefinitions
  assert.deepEqual(
    providers.map((provider) => provider.id),
    [
      'github',
      'npm',
      'pypi',
      'cargo',
      'conda',
      'dockerhub',
      'greasy_fork',
      'maven',
      'go'
    ]
  )
  assert.equal(
    providers.every(
      (provider) => !provider.presentation.select({ name: 'manual' }).id
    ),
    true
  )
  assert.deepEqual(
    providers
      .filter(
        (provider) =>
          provider.presentation.select({ name: 'npm', npm_id: 'test' }).id
      )
      .map((provider) => provider.id),
    ['npm']
  )
})

test('provider context shares run-local HTTP and GitHub state without global caches', () => {
  const first = createProviderContext('', {}, now)
  const second = createProviderContext('', {}, now)
  assert.equal(first.now, now)
  assert.notEqual(first.http, second.http)
  assert.notEqual(first.github, second.github)
  assert.equal(
    providerDefinitions.find((p) => p.id === 'go')?.enrich,
    undefined
  )
  assert.equal(
    providerDefinitions.find((p) => p.id === 'maven')?.enrich,
    undefined
  )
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
            : { description: 'long description', license: 'MIT' }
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
        if (url === `https://pypi.org/pypi/${id}/json`)
          return Response.json({ info: {} })
        if (url === `https://pypistats.org/api/packages/${normalized}/recent`)
          return Response.json({ data: { last_month: 20 } })
        return new Response(null, { status: 404 })
      }
    })
    assert.deepEqual(urls, [
      `https://pypi.org/pypi/${id}/json`,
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
        return Response.json({ license: 'MIT' })
      if (url.includes('pypistats'))
        return Response.json({ data: { last_month: 20 } })
      if (url.includes('pypi.org')) return Response.json({ info: {} })
      return Response.json({ crate: { recent_downloads: 90 } })
    }
  }
  const first = await enrichPackages(
    {
      name: 'test',
      npm_id: 'test',
      pypi_id: 'test',
      cargo_id: 'test',
      monthly_downloads: 10
    },
    now,
    deps
  )
  assert.equal(first.monthly_downloads, 90)
  assert.equal(first.license, 'MIT')
  assert.equal((await enrichPackages(first, now, deps)).monthly_downloads, 90)
})

test('Conda and Docker age averages, stars, Greasy Fork fan score, canonical Maven/Go links', async () => {
  const p = await enrichPackages(
    {
      name: 'test',
      conda_id: 'test',
      dockerhub_id: 'test',
      greasy_fork_id: '123',
      maven_id: 'a.b:c',
      go_id: 'example.org/a'
    },
    now,
    {
      fetch: async (input) => {
        const url = String(input)
        if (url.includes('anaconda'))
          return Response.json({
            created_at: '2026-09-03',
            files: [{ ndownloads: 90 }]
          })
        if (url.includes('docker'))
          return Response.json({
            date_registered: '2026-09-03',
            star_count: 3,
            pull_count: 60
          })
        return Response.json({ fan_score: -2, total_installs: 0 })
      }
    }
  )
  assert.equal(p.monthly_downloads, 50)
  assert.equal(p.star_count, 3)
  assert.equal(p.greasy_fork_fan_score, -2)
  assert.equal(p.greasy_fork_total_installs, 0)
  assert.equal(p.maven_url, undefined)
  assert.equal(p.go_url, undefined)
})

test('presentation-only Maven renders canonical encoded links and preserves manual URLs', async () => {
  for (const manual of [undefined, 'https://example.org/manual']) {
    const project: Project = {
      name: 'Maven',
      maven_id: 'a.b:c+d',
      maven_url: manual
    }
    const result = await enrichPackages(project, now)
    const expected = manual ?? 'https://central.sonatype.com/artifact/a.b/c%2Bd'
    assert.equal(result.maven_url, manual)
    assert.equal(project.maven_url, manual)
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
    assert.ok(output.includes(`[Maven](${expected})`), output)
  }
  for (const id of ['a', 'a:b:c', ':b', 'a:', 'a:b/c', 'a:b?c']) {
    assert.throws(
      () => parseDocument(`projects: [{name: Invalid, maven_id: "${id}"}]`),
      /Invalid/
    )
    assert.equal(mavenDefinition.presentation.href(id), undefined)
  }
})

test('Go presentation validates package IDs without generating stored URLs', () => {
  for (const id of [
    'https://evil.org/a',
    'example.org/../a',
    'example.org/a?b'
  ])
    assert.throws(
      () => parseDocument(`projects: [{name: Invalid, go_id: "${id}"}]`),
      /Invalid Go ID/
    )
})

test('optional 404 warns without erasing measured/manual data', async () => {
  const warnings: string[] = []
  const p = await enrichPackages(
    {
      name: 'test',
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

test('429 bounded retries respect Retry-After then fail closed', async () => {
  let calls = 0
  await assert.rejects(
    enrichPackages({ name: 'test', cargo_id: 'test' }, now, {
      retries: 1,
      fetch: async () => {
        calls++
        return new Response(null, {
          status: 429,
          headers: { 'retry-after': '0' }
        })
      }
    }),
    /429/
  )
  assert.equal(calls, 2)
})

for (const registry of ['npm', 'pypi', 'cargo']) {
  test(`${registry} 429 recovery uses fresh metrics instead of zero or old values`, async () => {
    const attempts = new Map<string, number>()
    const project: Project = { name: 'test', monthly_downloads: 5 }
    if (registry === 'npm') project.npm_id = 'test'
    if (registry === 'pypi') project.pypi_id = 'test'
    if (registry === 'cargo') project.cargo_id = 'test'
    const result = await enrichPackages(project, now, {
      fetch: async (input) => {
        const url = String(input)
        const attempt = (attempts.get(url) ?? 0) + 1
        attempts.set(url, attempt)
        if (attempt === 1)
          return new Response(null, {
            status: 429,
            headers: { 'retry-after': '0' }
          })
        if (url.includes('pypistats'))
          return Response.json({ data: { last_month: 20 } })
        if (url.includes('pypi.org')) return Response.json({ info: {} })
        if (url.includes('/downloads/')) return Response.json({ downloads: 20 })
        if (url.includes('crates.io'))
          return Response.json({ crate: { recent_downloads: 60 } })
        return Response.json({ name: 'test' })
      }
    })
    assert.equal(result.monthly_downloads, 25)
    assert.ok([...attempts.values()].every((attempt) => attempt === 2))
  })
}

test('registry timeout propagates and arbitrary URLs are rejected before request', async () => {
  await assert.rejects(
    enrichPackages({ name: 'test', cargo_id: 'https://evil.org/a' }, now),
    /Invalid/
  )
  await assert.rejects(
    enrichPackages({ name: 'test', cargo_id: 'test' }, now, {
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
    }),
    /Metadata request failed/
  )
})

test('HTTP 200 null, array, garbage and invalid download metrics fail closed', async () => {
  for (const body of [null, [], { garbage: true }]) {
    await assert.rejects(
      enrichPackages({ name: 'test', cargo_id: 'test' }, now, {
        fetch: async () => Response.json(body)
      }),
      /Invalid/
    )
  }
  for (const body of [
    { garbage: true },
    { downloads: '100' },
    { downloads: -1 },
    { downloads: null }
  ]) {
    await assert.rejects(
      enrichPackages({ name: 'test', npm_id: 'test' }, now, {
        fetch: async (input) =>
          Response.json(
            String(input).includes('/downloads/') ? body : { name: 'test' }
          )
      }),
      /Invalid registry/
    )
  }
})

test('npm validates only selected version and selected timestamps, not unused legacy history', async () => {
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
  const p = await enrichPackages({ name: 'test', npm_id: 'test' }, now, deps)
  assert.equal(p.description, 'Current package metadata')
  assert.equal(p.license, 'MIT')
  assert.equal(p.npm_latest_release_published_at, '2026-01-01')
  const malformed = {
    ...info,
    versions: {
      ...info.versions,
      '2.0.0': { license: ['invalid selected shape'] }
    }
  }
  await assert.rejects(
    enrichPackages({ name: 'test', npm_id: 'test' }, now, {
      fetch: async () => Response.json(malformed)
    }),
    /Invalid registry npm selected version/
  )
})

test('Cargo validates consumed first version without rejecting unused historical versions', async () => {
  const p = await enrichPackages({ name: 'test', cargo_id: 'test' }, now, {
    fetch: async () =>
      Response.json({
        crate: { name: 'test', recent_downloads: 0 },
        versions: [
          { license: 'MIT' },
          { license: ['unused legacy shape'] },
          null
        ]
      })
  })
  assert.equal(p.license, 'MIT')
  assert.equal(p.cargo_monthly_downloads, 0)
  await assert.rejects(
    enrichPackages({ name: 'test', cargo_id: 'test' }, now, {
      fetch: async () =>
        Response.json({ crate: { name: 'test' }, versions: [{ license: [] }] })
    }),
    /Invalid registry Cargo selected version/
  )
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
    '.hidden'
  ]) {
    let calls = 0
    await assert.rejects(
      enrichPackages({ name: 'test', npm_id }, now, {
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
