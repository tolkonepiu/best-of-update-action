import assert from 'node:assert/strict'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { run } from '../src/runner.ts'
import { parseHistory, writeHistory } from '../src/history/snapshot.ts'
import { HttpClient } from '../src/shared/http.ts'
import { z } from 'zod'
import { setImmediate } from 'node:timers/promises'
import type { Project } from '../src/model.ts'
import {
  GitHubProvider,
  NpmProvider,
  PypiProvider,
  type MetadataCollector,
  type Provider
} from '../src/providers/index.ts'
import { calculateProjectScore } from '../src/ranking/projectrank.ts'

const now = new Date('2026-12-03T12:00:00Z')
const fixture = `
configuration:
  min_projectrank: 10
  min_stars: 0
  min_description_length: 0
  require_license: false
  project_dead_months: 0
  ascii_description: false
projects:
  - name: visible
    github_id: example/visible
    description: Good project
    projectrank: 20
  - name: excluded
    github_id: example/excluded
    description: Low rank project
    projectrank: 1
    show: true
`

for (const mode of ['discovered', 'missing'] as const) {
  test(`default providers persist only verified root package IDs and metrics: ${mode}`, async (t) => {
    const root = await workspace(t)
    const yaml = `
configuration:
  min_projectrank: 0
  min_stars: 0
  require_license: false
projects:
  - github_id: example/package
`
    await writeFile(path.join(root, 'projects.yaml'), yaml)
    const urls: string[] = []
    t.mock.method(
      globalThis,
      'fetch',
      async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input))
        urls.push(url.href)
        if (url.hostname !== 'api.github.com') {
          assert.equal(new Headers(init?.headers).get('authorization'), null)
          if (mode === 'missing') return new Response(null, { status: 404 })
          if (url.hostname === 'registry.npmjs.org')
            return Response.json({ name: '@scope/pkg' })
          if (url.hostname === 'pypi.org')
            return Response.json({ info: { name: 'canonical-pypi' } })
          if (url.hostname === 'api.npmjs.org')
            return Response.json({ downloads: 30 })
          if (url.hostname === 'pypistats.org')
            return Response.json({ data: { last_month: 20 } })
          assert.fail(`Unexpected request ${url}`)
        }
        if (url.pathname === '/graphql')
          return Response.json({
            data: {
              repository: {
                id: 'R_package',
                nameWithOwner: 'example/package',
                description: 'Package description',
                homepageUrl: null,
                createdAt: '2025-01-01T00:00:00Z',
                pushedAt: null,
                licenseInfo: null,
                stargazers: { totalCount: 0 },
                forks: { totalCount: 0 },
                watchers: { totalCount: 0 },
                openIssues: { totalCount: 0 },
                closedIssues: { totalCount: 0 },
                pullRequests: { totalCount: 0 },
                defaultBranchRef: null,
                releases: { totalCount: 0 },
                packageJson: {
                  __typename: 'Blob',
                  text: '{"name":"@scope/pkg","secret":"raw-manifest"}'
                },
                pyprojectToml: {
                  __typename: 'Blob',
                  text: '[project]\nname = "Canonical_PyPI"'
                }
              }
            }
          })
        if (url.pathname.endsWith('/license'))
          return Response.json({ html_url: null })
        if (url.pathname.endsWith('/contributors')) return Response.json([])
        assert.fail(`Unexpected GitHub request ${url}`)
      }
    )
    const result = await run({ workspace: root, now, token: 'private-token' })
    const csv = await readFile(path.join(root, result.history_file), 'utf8')
    const [row] = parseHistory(csv)
    assert.ok(row)
    assert.equal(await readFile(path.join(root, 'projects.yaml'), 'utf8'), yaml)
    assert.doesNotMatch(
      csv,
      /raw-manifest|private-token|packageJson|pyprojectToml/
    )
    if (mode === 'missing') {
      assert.equal(row.npm_id, undefined)
      assert.equal(row.pypi_id, undefined)
      assert.equal(row.monthly_downloads, undefined)
      assert.ok(!urls.some((url) => /api\.npmjs|pypistats/.test(url)))
    } else {
      assert.equal(row.npm_id, '@scope/pkg')
      assert.equal(row.pypi_id, 'canonical-pypi')
      assert.equal(row.npm_monthly_downloads, 30)
      assert.equal(row.pypi_monthly_downloads, 20)
      assert.equal(row.monthly_downloads, 50)
      assert.deepEqual(row.metadata?.monthly_download_sources, {
        npm: 30,
        pypi: 20
      })
      assert.equal(row.projectrank, Math.round(calculateProjectScore(row, now)))
      assert.ok(
        calculateProjectScore(row, now) >
          calculateProjectScore(
            {
              ...row,
              monthly_downloads: undefined,
              npm_monthly_downloads: undefined,
              pypi_monthly_downloads: undefined,
              metadata: {}
            },
            now
          )
      )
      assert.equal(
        urls.filter((url) => url.startsWith('https://registry.npmjs.org/'))
          .length,
        1
      )
    }
  })
}

test('CSV overflow history skips only contributors until day 30, refreshes observation, then clears on success', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    `
configuration:
  min_projectrank: 0
  min_stars: 0
  require_license: false
projects:
  - github_id: example/repo
`
  )
  let exact = false
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: unknown) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    if (url.pathname === '/graphql')
      return Response.json({
        data: {
          repository: {
            id: 'R_overflow',
            nameWithOwner: 'example/repo',
            description: 'Repository',
            homepageUrl: null,
            createdAt: '2025-01-01T00:00:00Z',
            pushedAt: null,
            licenseInfo: null,
            stargazers: { totalCount: 0 },
            forks: { totalCount: 0 },
            watchers: { totalCount: 0 },
            openIssues: { totalCount: 0 },
            closedIssues: { totalCount: 0 },
            pullRequests: { totalCount: 0 },
            defaultBranchRef: {
              target: { committedDate: '2026-12-01T00:00:00Z' }
            },
            releases: { totalCount: 1 }
          }
        }
      })
    if (url.pathname.endsWith('/license'))
      return Response.json({ html_url: null })
    if (url.pathname.endsWith('/contributors'))
      return exact
        ? Response.json([{}])
        : Response.json(
            {
              message:
                'The history or contributor list is too large to list contributors for this repository via the API.'
            },
            { status: 403 }
          )
    if (url.pathname.endsWith('/commits') || url.pathname.endsWith('/releases'))
      return Response.json([])
    assert.fail(`Unexpected request ${url}`)
  })
  for (const [day, checkedDay, contributors] of [
    [0, 0, 1],
    [29, 0, 0],
    [30, 30, 1],
    [60, undefined, 1]
  ] as const) {
    calls.length = 0
    exact = day === 60
    const date = new Date(now.getTime() + day * 86_400_000)
    const result = await run({
      workspace: root,
      now: date,
      token: 'private-token'
    })
    const [row] = parseHistory(
      await readFile(path.join(root, result.history_file), 'utf8')
    )
    assert.ok(row)
    assert.deepEqual(
      row.metadata?.github_contributors_overflow,
      checkedDay === undefined
        ? undefined
        : {
            repository_id: 'R_overflow',
            checked_at: new Date(
              now.getTime() + checkedDay * 86_400_000
            ).toISOString()
          }
    )
    assert.equal(row.contributor_count, exact ? 1 : undefined)
    assert.equal(
      calls.filter((call) => call.endsWith('/contributors')).length,
      contributors
    )
    assert.equal(calls.filter((call) => call === '/graphql').length, 1)
    assert.equal(calls.filter((call) => call.endsWith('/commits')).length, 2)
    for (const route of ['/license', '/releases'])
      assert.equal(calls.filter((call) => call.endsWith(route)).length, 1)
  }
})

for (const field of ['npm_id', 'pypi_id']) {
  test(`manual ${field} fails before HTTP and leaves published outputs unchanged`, async (t) => {
    const root = await workspace(t)
    const yaml = fixture.replace(
      'github_id: example/visible',
      `github_id: example/visible\n    ${field}: package`
    )
    await writeFile(path.join(root, 'projects.yaml'), yaml)
    await writeFile(path.join(root, 'README.md'), 'Published README\n')
    await writeFile(path.join(root, 'latest-changes.md'), 'Published changes\n')
    t.mock.method(globalThis, 'fetch', async () =>
      assert.fail('Unexpected HTTP request')
    )
    await assert.rejects(
      run({ workspace: root, now, token: 'private-token' }),
      new RegExp(`Unrecognized key.*${field}`)
    )
    assert.equal(await readFile(path.join(root, 'projects.yaml'), 'utf8'), yaml)
    assert.equal(
      await readFile(path.join(root, 'README.md'), 'utf8'),
      'Published README\n'
    )
    assert.equal(
      await readFile(path.join(root, 'latest-changes.md'), 'utf8'),
      'Published changes\n'
    )
    assert.deepEqual((await readdir(root)).sort(), [
      'README.md',
      'latest-changes.md',
      'projects.yaml'
    ])
  })
}

async function workspace(t: {
  after: (callback: () => Promise<void>) => void
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'best-of-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'projects.yaml'), fixture)
  return root
}

/** A stand-in that applies to the same projects as `base`. */
function like(base: Provider): Pick<MetadataCollector, 'id' | 'view'> {
  return { id: base.id, view: (project) => base.view(project) }
}
const githubDefinition = like(new GitHubProvider())
const npmDefinition = like(new NpmProvider())
const pypiDefinition = like(new PypiProvider())

function provider(
  enrich: (project: Project) => Promise<Project>
): MetadataCollector {
  return { ...githubDefinition, enrich }
}

test('README retains filtered projects in collapsed sections while every changes file excludes them', async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    ',github_id,name,projectrank,show\n0,example/visible,visible,19,True\n1,example/excluded,excluded,2,False\n'
  )
  const result = await run({
    workspace: root,
    now,
    providers: []
  })
  assert.equal(result.project_count, 1)
  const readme = await readFile(path.join(root, result.output_file), 'utf8')
  assert.ok(readme.includes('visible'))
  assert.match(readme, /<details\b[^>]*>[\s\S]*excluded[\s\S]*<\/details>/)
  for (const file of [result.updates_file, 'history/2026-12-03_changes.md']) {
    const markdown = await readFile(path.join(root, file), 'utf8')
    assert.ok(markdown.includes('visible'), file)
    assert.ok(!markdown.includes('excluded'), file)
    assert.ok(!markdown.includes('href="{}"'), file)
    assert.ok(!/hidden projects/i.test(markdown), file)
  }
  const rows = parseHistory(
    await readFile(path.join(root, result.history_file), 'utf8')
  )
  assert.equal(rows.length, 2)
  assert.equal(rows.find((project) => project.name === 'excluded')?.show, false)
})

test('README and latest changes show history badges alongside status badges', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    fixture.replace(
      '    projectrank: 20',
      '    projectrank: 20\n    metadata: { commercial: true }'
    ) +
      `
  - name: newcomer
    github_id: example/newcomer
    created_at: 2026-11-01
    projectrank: 20
  - name: collection
    github_id: example/collection
    group: true
    group_id: collection
    projectrank: 20
    projects:
      - name: falling-child
        github_id: example/falling-child
        projectrank: 20
        archived: true
      - github_id: example/hidden-child
        projectrank: 1
`
  )
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      { github_id: 'example/visible', projectrank: 19 },
      { github_id: 'example/collection', projectrank: 20 },
      { github_id: 'example/falling-child', projectrank: 21 }
    ])
  )
  const result = await run({ workspace: root, now, providers: [] })
  for (const file of [result.updates_file, result.output_file]) {
    const markdown = await readFile(path.join(root, file), 'utf8')
    assert.match(markdown, />newcomer<\/a><\/b> \([^\n)]*🐣 · ➕\)/, file)
    assert.match(markdown, />visible<\/a><\/b> \([^\n)]*💲 · 📈\)/, file)
    assert.match(markdown, />falling-child<\/a><\/b> \([^\n)]*📉 · 🗄️\)/, file)
  }
  const readme = await readFile(path.join(root, result.output_file), 'utf8')
  assert.match(readme, /_1 projects are hidden because/)
  const csv = await readFile(path.join(root, result.history_file), 'utf8')
  assert.doesNotMatch(csv.split('\n')[0]!, /\b(?:new_addition|trending)\b/)
})

test('runner matches historical GitHub aliases despite display renames and ignores future snapshots', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    fixture
      .replace('name: visible', 'name: Renamed visible')
      .replace('projectrank: 1\n', 'projectrank: 20\n')
  )
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      {
        github_id: 'example/old-visible',
        updated_github_id: 'EXAMPLE/VISIBLE',
        name: 'Old display name',
        projectrank: 19
      },
      {
        github_id: 'example/different',
        name: 'excluded',
        projectrank: 20
      }
    ])
  )
  const future = writeHistory([
    { github_id: 'example/visible', name: 'Future display', projectrank: 10 },
    { github_id: 'example/excluded', name: 'excluded', projectrank: 20 }
  ])
  await writeFile(path.join(root, 'history/2026-12-04_projects.csv'), future)
  const result = await run({ workspace: root, now, providers: [] })
  const changes = await readFile(path.join(root, result.updates_file), 'utf8')
  const [trending, added] = changes.split('## ➕ Added Projects')
  assert.ok(trending.includes('Renamed visible'))
  assert.ok(!trending.includes('excluded'))
  assert.ok(added.includes('excluded'))
  assert.ok(!added.includes('Renamed visible'))
  assert.equal(
    await readFile(path.join(root, 'history/2026-12-04_projects.csv'), 'utf8'),
    future
  )
})

test('hide_archived retains collapsed README rows and CSV but excludes archives from all changes', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    fixture.replace('configuration:', 'configuration:\n  hide_archived: true') +
      `
  - name: archived-standalone
    github_id: example/archived-standalone
    archived: true
    projectrank: 20
    show: true
  - name: archived-resource
    github_id: example/archived-resource
    archived: true
    resource: true
  - name: collection
    github_id: example/collection
    group: true
    group_id: collection
    projectrank: 20
    projects:
      - name: archived-child
        github_id: example/archived-child
        archived: true
        projectrank: 20
      - name: healthy-child
        github_id: example/healthy-child
        projectrank: 20
  - name: archived-heading
    github_id: example/archived-heading
    archived: true
    group: true
    group_id: archived
    projectrank: 20
    projects:
      - name: heading-child
        github_id: example/heading-child
        projectrank: 20
`
  )
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      {
        github_id: 'example/visible',
        name: 'visible',
        projectrank: 19,
        show: true
      },
      {
        github_id: 'example/archived-standalone',
        name: 'archived-standalone',
        projectrank: 19,
        show: true
      }
    ])
  )
  const result = await run({ workspace: root, now, providers: [] })
  const readme = await readFile(path.join(root, result.output_file), 'utf8')
  const collapsed = readme.slice(readme.indexOf('Show 4 hidden projects...'))
  assert.ok(collapsed.startsWith('Show 4 hidden projects...'))
  for (const name of [
    'archived-standalone',
    'archived-resource',
    'archived-heading'
  ])
    assert.ok(collapsed.includes(`>${name}</a></b>`), name)
  assert.ok(!readme.includes('archived-child'))
  assert.ok(!readme.includes('heading-child'))
  assert.ok(readme.includes('healthy-child'))
  assert.ok(readme.includes("1 projects are hidden because they don't fulfill"))
  for (const file of [result.updates_file, 'history/2026-12-03_changes.md']) {
    const markdown = await readFile(path.join(root, file), 'utf8')
    assert.ok(markdown.includes('visible'), file)
    assert.ok(markdown.includes('healthy-child'), file)
    assert.ok(!markdown.includes('archived-'), file)
    assert.ok(!markdown.includes('heading-child'), file)
  }
  const rows = parseHistory(
    await readFile(path.join(root, result.history_file), 'utf8')
  )
  assert.equal(rows.length, 9)
  for (const project of rows.filter((project) => project.archived))
    assert.equal(project.show, false, project.name)
  assert.equal(
    rows.find((project) => project.name === 'healthy-child')!.show,
    true
  )
})

for (const [status, withHistory] of [
  ['not_found', false],
  ['not_found', true],
  ['blocked', false],
  ['blocked', true]
] as const) {
  test(`confirmed ${status} GitHub rows are absent from all Markdown, with history=${withHistory}`, async (t) => {
    const root = await workspace(t)
    await writeFile(
      path.join(root, 'projects.yaml'),
      fixture
        .replace('min_stars: 0', 'min_stars: 1')
        .replace('projectrank: 1\n', 'projectrank: 99\n') +
        `
  - name: unavailable
    github_id: example/unavailable
    description: Manual description
    projectrank: 99
    show: true
`
    )
    if (withHistory) {
      await mkdir(path.join(root, 'history'))
      await writeFile(
        path.join(root, 'history/2026-12-02_projects.csv'),
        writeHistory([
          {
            name: 'unavailable',
            github_id: 'example/unavailable',
            projectrank: 20,
            star_count: 999,
            commit_count: 999,
            monthly_downloads: 999,
            show: true
          }
        ])
      )
    }
    const calls: string[] = []
    let available = false
    const providers: MetadataCollector[] = [
      provider(async (project) => {
        if (project.name !== 'unavailable')
          return project.name === 'visible'
            ? { ...project, star_count: 123 }
            : project
        calls.push('github')
        return available
          ? {
              ...project,
              star_count: 123,
              commit_count: 45,
              npm_id: 'unavailable-package'
            }
          : {
              ...project,
              metadata: {
                github_unavailable: status,
                ...(status === 'blocked'
                  ? { github_block_reason: 'dmca' as const }
                  : {})
              }
            }
      }),
      {
        ...npmDefinition,
        enrich: async (project) => {
          calls.push('npm')
          assert.equal(
            project.metadata?.github_unavailable,
            available ? undefined : status
          )
          return {
            ...project,
            npm_monthly_downloads: 23,
            monthly_downloads: 23
          }
        }
      }
    ]
    const result = await run({ workspace: root, now, providers })
    assert.deepEqual(calls, ['github'])
    assert.equal(result.project_count, 1)
    for (const file of [
      result.output_file,
      result.updates_file,
      'history/2026-12-03_changes.md'
    ]) {
      const markdown = await readFile(path.join(root, file), 'utf8')
      assert.ok(markdown.includes('visible'), file)
      assert.ok(!markdown.includes('unavailable'), file)
      assert.doesNotMatch(markdown, /Trending Down/, file)
      if (file === result.output_file)
        assert.match(
          markdown,
          /<details\b[^>]*>[\s\S]*excluded[\s\S]*<\/details>/
        )
      else assert.ok(!markdown.includes('excluded'), file)
    }
    const csv = await readFile(path.join(root, result.history_file), 'utf8')
    assert.match(csv, /^unavailable,,false,/m)
    const rows = parseHistory(csv)
    assert.equal(rows.length, 3)
    assert.equal(
      rows.find((project) => project.name === 'excluded')!.show,
      false
    )
    const row = rows.find((project) => project.name === 'unavailable')!
    assert.equal(row.github_id, 'example/unavailable')
    assert.equal(row.description, 'Manual description')
    assert.equal(row.metadata?.github_unavailable, status)
    assert.equal(
      row.metadata?.github_block_reason,
      status === 'blocked' ? 'dmca' : undefined
    )
    assert.equal(row.projectrank, undefined)
    assert.equal(row.projectrank_placing, undefined)
    assert.equal(row.star_count, undefined)
    assert.equal(row.commit_count, undefined)
    assert.equal(row.npm_id, undefined)
    assert.equal(row.monthly_downloads, undefined)
    assert.equal(row.npm_monthly_downloads, undefined)
    assert.equal(row.show, false)

    available = true
    const recovered = await run({
      workspace: root,
      now: new Date('2026-12-04T12:00:00Z'),
      providers
    })
    const fresh = parseHistory(
      await readFile(path.join(root, recovered.history_file), 'utf8')
    ).find((project) => project.name === 'unavailable')!
    assert.equal(fresh.metadata?.github_unavailable, undefined)
    assert.equal(fresh.star_count, 123)
    assert.equal(fresh.commit_count, 45)
    assert.equal(fresh.monthly_downloads, 23)
    assert.equal(fresh.npm_id, 'unavailable-package')
    assert.deepEqual(calls, ['github', 'github', 'npm'])
    assert.equal(fresh.show, true)
    assert.equal(fresh.trending, undefined)
    assert.ok(
      (await readFile(path.join(root, recovered.output_file), 'utf8')).includes(
        'unavailable'
      )
    )
    for (const file of [
      recovered.updates_file,
      'history/2026-12-04_changes.md'
    ]) {
      assert.ok(
        !(await readFile(path.join(root, file), 'utf8')).includes(
          'unavailable'
        ),
        file
      )
    }
  })
}

for (const status of ['not_found', 'blocked'] as const) {
  test(`a ${status} group member is skipped without hiding healthy group members`, async (t) => {
    const root = await workspace(t)
    await writeFile(
      path.join(root, 'projects.yaml'),
      fixture +
        `
  - name: collection
    github_id: example/collection
    group: true
    group_id: collection
    projectrank: 99
    show: true
    monthly_downloads: 7
    projects:
      - name: healthy-member
        github_id: example/healthy-member
        projectrank: 20
        star_count: 123
        monthly_downloads: 11
      - name: missing-member
        github_id: example/missing
        projectrank: 99
        show: true
        monthly_downloads: 999
        star_count: 999
`
    )
    const warnings: string[] = []
    const result = await run({
      workspace: root,
      now,
      warn: (message) => warnings.push(message),
      providers: [
        provider(async (project) =>
          project.name === 'missing-member'
            ? { ...project, metadata: { github_unavailable: status } }
            : project
        )
      ]
    })
    assert.deepEqual(warnings, [])
    assert.equal(result.project_count, 3)
    for (const file of [
      result.output_file,
      result.updates_file,
      'history/2026-12-03_changes.md'
    ]) {
      const markdown = await readFile(path.join(root, file), 'utf8')
      assert.ok(markdown.includes('visible'), file)
      for (const name of ['collection', 'healthy-member'])
        assert.ok(markdown.includes(name), `${file}: ${name}`)
      assert.ok(!markdown.includes('missing-member'), file)
    }
    const csv = await readFile(path.join(root, result.history_file), 'utf8')
    assert.match(csv, /^collection,99,true,/m)
    assert.match(csv, /^missing-member,,false,/m)
    const rows = parseHistory(csv)
    assert.equal(rows.length, 5)
    const group = rows.find((project) => project.group)!
    assert.equal(group.monthly_downloads, 18)
    assert.equal(group.star_count, 123)
    assert.equal(group.projectrank, 99)
    assert.equal(group.show, true)
    const missing = rows.find((project) => project.name === 'missing-member')!
    assert.equal(missing.monthly_downloads, 999)
    assert.equal(missing.star_count, 999)
    assert.equal(missing.projectrank, undefined)
    assert.equal(missing.metadata?.github_unavailable, status)
    assert.equal(
      rows.find((project) => project.name === 'healthy-member')!.show,
      true
    )
  })
}

for (const status of ['not_found', 'blocked'] as const) {
  test(`a ${status} group heading does not hide standalone healthy members in Markdown`, async (t) => {
    const root = await workspace(t)
    await writeFile(
      path.join(root, 'projects.yaml'),
      fixture +
        `
  - name: unavailable-heading
    group: true
    group_id: collection
    github_id: example/heading
    projectrank: 99
    show: true
    projects:
      - name: standalone-member
        github_id: example/standalone-member
        projectrank: 20
        star_count: 123
`
    )
    const result = await run({
      workspace: root,
      now,
      providers: [
        provider(async (project) =>
          project.group
            ? { ...project, metadata: { github_unavailable: status } }
            : project
        )
      ]
    })
    assert.equal(result.project_count, 2)
    for (const file of [
      result.output_file,
      result.updates_file,
      'history/2026-12-03_changes.md'
    ]) {
      const markdown = await readFile(path.join(root, file), 'utf8')
      assert.ok(markdown.includes('standalone-member'), file)
      assert.ok(!markdown.includes('unavailable-heading'), file)
    }
    const rows = parseHistory(
      await readFile(path.join(root, result.history_file), 'utf8')
    )
    assert.equal(rows.length, 4)
    const heading = rows.find((project) => project.group)!
    assert.equal(heading.projectrank, undefined)
    assert.equal(heading.star_count, undefined)
    assert.equal(heading.show, false)
    assert.equal(heading.metadata?.github_unavailable, status)
  })
}

for (const failure of [
  new Error('GitHub returned 502 after retries'),
  new Error('GitHub returned a null repository'),
  new Error('GitHub returned malformed metadata'),
  new Error(
    'Invalid GitHub metadata response (HTTP 200); root=string; <root>:invalid_type expected=object actual=string; operation=POST /graphql (metadata), contentType=text/html, attempts=1'
  )
]) {
  test(`issue #951: ${failure.message} leaves published outputs byte-for-byte unchanged`, async (t) => {
    const root = await workspace(t)
    await mkdir(path.join(root, 'history'))
    const files = [
      'README.md',
      'latest-changes.md',
      'history/2026-12-02_projects.csv',
      'history/2026-12-03_projects.csv',
      'history/2026-12-03_changes.md'
    ]
    for (const file of files) {
      await writeFile(
        path.join(root, file),
        file.endsWith('_projects.csv')
          ? ',github_id,name,projectrank,show\n0,example/visible,visible,43,True\n'
          : `Published ${file}\n`
      )
    }
    const before = await Promise.all(
      files.map((file) => readFile(path.join(root, file)))
    )
    await assert.rejects(
      run({
        workspace: root,
        now,
        providers: [
          provider(async (project) => {
            assert.ok(!project.homepage)
            assert.ok(project.github_id)
            throw failure
          })
        ]
      }),
      (error) => {
        assert.ok(error instanceof Error)
        assert.match(error.message, /"example\/visible" via github/)
        assert.ok(error.message.includes(failure.message))
        assert.equal(error.cause, failure)
        return true
      }
    )
    const after = await Promise.all(
      files.map((file) => readFile(path.join(root, file)))
    )
    assert.deepEqual(after, before)
    assert.deepEqual(
      (await readdir(path.join(root, 'history'))).sort(),
      files
        .slice(2)
        .map((file) => path.basename(file))
        .sort()
    )
  })
}

test('failed acquisition does not create initial outputs/history', async (t) => {
  const root = await workspace(t)
  await assert.rejects(
    run({
      workspace: root,
      now,
      providers: [
        provider(async () => {
          throw new Error('Rate limited')
        })
      ]
    }),
    /Rate limited/
  )
  assert.deepEqual(await readdir(root), ['projects.yaml'])
})

test('null history folder disables snapshots but keeps latest-changes', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    fixture.replace(
      'configuration:',
      'configuration:\n  projects_history_folder: null'
    )
  )
  const result = await run({
    workspace: root,
    now,
    providers: []
  })
  assert.equal(result.history_file, '')
  assert.equal(result.updates_file, 'latest-changes.md')
  assert.deepEqual((await readdir(root)).sort(), [
    'README.md',
    'latest-changes.md',
    'projects.yaml'
  ])
})

test('output must not overwrite the source YAML', async (t) => {
  const root = await workspace(t)
  const source = fixture.replace(
    'configuration:',
    'configuration:\n  output_file: projects.yaml'
  )
  await writeFile(path.join(root, 'projects.yaml'), source)
  await assert.rejects(
    run({ workspace: root, now }),
    /must not overwrite input/
  )
  assert.equal(await readFile(path.join(root, 'projects.yaml'), 'utf8'), source)
})

test('paths cannot escape the workspace, including through symlinks', async (t) => {
  const root = await workspace(t)
  for (const output of ['../escape.md', '/tmp/escape.md']) {
    await writeFile(
      path.join(root, 'projects.yaml'),
      fixture.replace(
        'configuration:',
        `configuration:\n  output_file: ${output}`
      )
    )
    await assert.rejects(run({ workspace: root, now }), /repository|relative/)
  }
  const external = await mkdtemp(path.join(os.tmpdir(), 'best-of-external-'))
  t.after(() => rm(external, { recursive: true, force: true }))
  await symlink(external, path.join(root, 'outside'))
  await writeFile(
    path.join(root, 'projects.yaml'),
    fixture.replace(
      'configuration:',
      'configuration:\n  output_file: outside/README.md'
    )
  )
  await assert.rejects(run({ workspace: root, now }), /Symlink leaves/)
  assert.deepEqual(await readdir(external), [])
})

test('a symlink alias must not let an output overwrite the input', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'actual.yaml'),
    fixture.replace(
      'configuration:',
      'configuration:\n  output_file: actual.yaml'
    )
  )
  await rm(path.join(root, 'projects.yaml'))
  await symlink('actual.yaml', path.join(root, 'projects.yaml'))
  await assert.rejects(
    run({ workspace: root, now }),
    /must not overwrite input/
  )
})

test('output collisions and symlink aliases of header/footer fail before acquisition', async (t) => {
  for (const input of [
    'markdown_header_file',
    'markdown_footer_file',
    'collision'
  ]) {
    const root = await workspace(t)
    const output = input === 'collision' ? 'latest-changes.md' : 'template.md'
    if (input !== 'collision') {
      await writeFile(path.join(root, 'template.md'), 'Keep trusted template')
      await symlink('template.md', path.join(root, 'template-alias.md'))
    }
    await writeFile(
      path.join(root, 'projects.yaml'),
      fixture.replace(
        'configuration:',
        `configuration:\n  output_file: ${output}${input === 'collision' ? '' : `\n  ${input}: template-alias.md`}`
      )
    )
    await assert.rejects(
      run({
        workspace: root,
        now,
        providers: [
          provider(async () => {
            throw new Error('Must not acquire metadata')
          })
        ]
      }),
      /Generated paths must be distinct and must not overwrite input files/
    )
    if (input !== 'collision')
      assert.equal(
        await readFile(path.join(root, 'template.md'), 'utf8'),
        'Keep trusted template'
      )
  }
})

test('new output leaves through an internal directory alias cannot collide', async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, 'real'))
  await symlink('real', path.join(root, 'alias'))
  const source = fixture.replace(
    'configuration:',
    'configuration:\n  output_file: alias/2026-12-03_changes.md\n  projects_history_folder: real'
  )
  await writeFile(path.join(root, 'projects.yaml'), source)
  await assert.rejects(
    run({
      workspace: root,
      now,
      providers: [
        provider(async () => {
          throw new Error('Must not acquire metadata')
        })
      ]
    }),
    /Generated paths must be distinct/
  )
  assert.equal(await readFile(path.join(root, 'projects.yaml'), 'utf8'), source)
  assert.deepEqual(await readdir(path.join(root, 'real')), [])
})

test('nested group children are enriched and filtered just like flat projects', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    `
configuration:
  min_projectrank: 10
  min_stars: 0
  min_description_length: 0
  require_license: false
projects:
  - name: collection
    github_id: example/collection
    group: true
    group_id: collection
    projectrank: 20
    projects:
      - name: nested
        github_id: example/nested
      - name: nested-excluded
        github_id: example/nested-excluded
        projectrank: 1
`
  )
  const acquired: string[] = []
  await run({
    workspace: root,
    now,
    providers: [
      provider(async (project) => {
        acquired.push(project.github_id)
        return project.github_id === 'example/nested'
          ? { ...project, projectrank: 20 }
          : project
      })
    ]
  })
  assert.ok(acquired.includes('example/nested'))
  for (const file of [
    'README.md',
    'latest-changes.md',
    'history/2026-12-03_changes.md'
  ]) {
    const markdown = await readFile(path.join(root, file), 'utf8')
    assert.ok(markdown.includes('nested'))
    assert.ok(!markdown.includes('nested-excluded'), file)
    assert.equal(
      markdown.includes(
        "_1 projects are hidden because they don't fulfill the minimal requirements._"
      ),
      file === 'README.md',
      file
    )
  }
})

test('composed providers run in order, share the run date, and skip unsupported projects', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    `
configuration:
  min_projectrank: 0
  min_stars: 0
  min_description_length: 0
  require_license: false
projects:
  - name: composed
    github_id: example/composed
`
  )
  const calls: string[] = []
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      { github_id: 'example/composed', name: 'composed', projectrank: 1 }
    ])
  )
  let sharedHttp: HttpClient | undefined
  let sharedGithub: unknown
  await run({
    workspace: root,
    now,
    providers: [
      {
        ...githubDefinition,
        enrich: async (project, context) => {
          assert.equal(context.now, now)
          sharedHttp = context.http
          sharedGithub = context.github
          calls.push('github')
          return {
            ...project,
            npm_id: 'example-package',
            homepage: 'https://github.com/example/composed'
          }
        }
      },
      {
        ...pypiDefinition,
        enrich: async () => {
          throw new Error('Unsupported provider must not run')
        }
      },
      {
        ...npmDefinition,
        enrich: async (project, context) => {
          assert.equal(context.now, now)
          assert.equal(context.http, sharedHttp)
          assert.equal(context.github, sharedGithub)
          assert.equal(project.homepage, 'https://github.com/example/composed')
          calls.push('npm')
          return { ...project, npm_monthly_downloads: 15 }
        }
      }
    ]
  })
  assert.deepEqual(calls, ['github', 'npm'])
  const result = await readFile(path.join(root, 'README.md'), 'utf8')
  assert.ok(result.includes('composed'))
})

test('a fatal provider error stops workers from starting more projects', async (t) => {
  const root = await workspace(t)
  await writeFile(
    path.join(root, 'projects.yaml'),
    `projects:\n${Array.from(
      { length: 8 },
      (_, index) =>
        `  - name: project-${index}\n    github_id: example/project-${index}\n`
    ).join('')}`
  )
  const calls: string[] = []
  let markStarted!: () => void
  let releaseWorkers!: () => void
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const release = new Promise<void>((resolve) => {
    releaseWorkers = resolve
  })
  const failure = new Error('Registry rate-limit budget exhausted')
  const signals: AbortSignal[] = []
  let nextProviderCalls = 0
  const pending = run({
    workspace: root,
    now,
    providers: [
      {
        ...githubDefinition,
        enrich: async (project, context) => {
          assert.ok(context.signal)
          signals.push(context.signal)
          calls.push(project.github_id)
          if (calls.length === 4) markStarted()
          if (project.name === 'project-0') {
            await started
            throw failure
          }
          await release
          return project
        }
      },
      provider(async (project) => {
        nextProviderCalls++
        return project
      })
    ]
  })
  await assert.rejects(pending, /project-0.*github.*Registry rate-limit/)
  releaseWorkers()
  await setImmediate()
  assert.equal(calls.length, 4)
  assert.equal(new Set(signals).size, 1)
  assert.ok(
    signals.every((signal) => signal.aborted && signal.reason.cause === failure)
  )
  assert.equal(nextProviderCalls, 0)
  assert.deepEqual(await readdir(root), ['projects.yaml'])
})

test('a recovered registry 429 publishes fresh metrics, not values from history', async (t) => {
  const root = await workspace(t)
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      {
        github_id: 'example/visible',
        name: 'visible',
        projectrank: 20,
        monthly_downloads: 999
      }
    ])
  )
  let calls = 0
  const http = new HttpClient({
    fetch: async () =>
      ++calls === 1
        ? new Response(null, { status: 429, headers: { 'retry-after': '0' } })
        : Response.json({ downloads: 23 })
  })
  const result = await run({
    workspace: root,
    now,
    providers: [
      provider(async (project) => ({ ...project, npm_id: project.name })),
      {
        ...npmDefinition,
        enrich: async (project) => {
          const metrics = await http.getJson(
            `https://api.npmjs.org/downloads/point/last-month/${project.name}`,
            z.object({ downloads: z.number() })
          )
          assert.ok(metrics)
          return { ...project, monthly_downloads: metrics.downloads }
        }
      }
    ]
  })
  const projects = parseHistory(
    await readFile(path.join(root, result.history_file), 'utf8')
  )
  assert.equal(
    projects.find((project) => project.name === 'visible')?.monthly_downloads,
    23
  )
  assert.equal(result.project_count, 1)
  assert.equal(calls, 3)
})

test('an exhausted registry 429 preserves outputs and names the project and provider', async (t) => {
  const root = await workspace(t)
  await writeFile(path.join(root, 'README.md'), 'Published README\n')
  await writeFile(path.join(root, 'latest-changes.md'), 'Published changes\n')
  const http = new HttpClient({
    fetch: async () =>
      new Response(null, {
        status: 429,
        headers: { 'retry-after': '3600' }
      })
  })
  await assert.rejects(
    run({
      workspace: root,
      now,
      providers: [
        provider(async (project) => ({ ...project, npm_id: project.name })),
        {
          ...npmDefinition,
          enrich: async (project) => {
            await http.getJson(
              `https://registry.npmjs.org/${project.name}`,
              z.object({})
            )
            return project
          }
        }
      ]
    }),
    (error) => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /"example\/(visible|excluded)" via npm/)
      assert.match(error.message, /registry\.npmjs\.org/)
      assert.match(String(error.cause), /HTTP 429/)
      return true
    }
  )
  assert.equal(
    await readFile(path.join(root, 'README.md'), 'utf8'),
    'Published README\n'
  )
  assert.equal(
    await readFile(path.join(root, 'latest-changes.md'), 'utf8'),
    'Published changes\n'
  )
  assert.deepEqual((await readdir(root)).sort(), [
    'README.md',
    'latest-changes.md',
    'projects.yaml'
  ])
})
