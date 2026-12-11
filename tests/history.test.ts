import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/document/configuration.ts'
import { getChanges } from '../src/history/changes.ts'
import { parseHistory, writeHistory } from '../src/history/snapshot.ts'
import type { Project } from '../src/model.ts'

test('package IDs and metrics remain compatible with CSV history', () => {
  const rows: Project[] = [
    {
      github_id: 'owner/repo',
      name: 'Package',
      npm_id: '@scope/pkg',
      pypi_id: 'Foo__BAR',
      npm_monthly_downloads: 15,
      pypi_monthly_downloads: 20,
      monthly_downloads: 35,
      metadata: { monthly_download_sources: { npm: 15, pypi: 20 } }
    }
  ]
  assert.deepEqual(parseHistory(writeHistory(rows)), rows)
})

test('legacy pandas CSV unnamed index, Python booleans, empty counts', () => {
  const projects = parseHistory(
    ",github_id,name,projectrank,show,star_count,labels\n0,owner/sample,Sample,10,True,,\"['one', 'two']\"\n1,owner/hidden,Hidden,0,False,0,[]\n"
  )
  assert.deepEqual(projects, [
    {
      github_id: 'owner/sample',
      name: 'Sample',
      projectrank: 10,
      show: true,
      labels: ['one', 'two']
    },
    {
      github_id: 'owner/hidden',
      name: 'Hidden',
      projectrank: 0,
      show: false,
      star_count: 0,
      labels: []
    }
  ])
})

test('CSV roundtrip preserves all flat rows, exact identities and metadata JSON', () => {
  const projects: Project[] = [
    {
      github_id: 'Owner/Literal',
      updated_github_id: 'NewOwner/Literal',
      name: '=literal display name',
      projectrank: 0,
      show: false,
      description: 'comma, quote " and\nnewline',
      labels: ['a'],
      metadata: {
        arbitrary: ['a', 1],
        nested: { ok: true },
        commercial: true,
        monthly_download_sources: { npm: 12, pypi: 0 }
      }
    },
    {
      name: 'Visible',
      github_id: 'owner/visible',
      homepage: 'https://example.com',
      license: 'MIT',
      license_url: 'https://github.com/owner/visible/blob/main/LICENSE',
      show: true,
      star_count: 0
    }
  ]
  const csv = writeHistory(projects)
  assert.ok(csv.startsWith('name,projectrank,show,'))
  assert.deepEqual(parseHistory(csv), projects)
  assert.equal(writeHistory(parseHistory(csv)), csv)
  assert.throws(
    () => parseHistory('github_id,projectrank\nowner/broken,not-number\n'),
    /Invalid history number/
  )
})

test('CSV history trims project text without changing case or internal whitespace', () => {
  const [project] = parseHistory(
    'github_id,name,description\n  Owner/Example  ,  Display  name  ," \tFirst  line\nsecond line \n"\n'
  )

  assert.equal(project.github_id, 'Owner/Example')
  assert.equal(project.name, 'Display  name')
  assert.equal(project.description, 'First  line\nsecond line')
})

test('CSV stores scores with one decimal without rounding the in-memory sort key', () => {
  const projects: Project[] = [
    {
      github_id: 'owner/fractional',
      name: 'fractional',
      projectrank: 15,
      score: 15.149,
      monorepo: true
    },
    {
      github_id: 'owner/integer',
      name: 'integer',
      projectrank: 12,
      score: 12,
      monorepo: false
    }
  ]
  const csv = writeHistory(projects)
  assert.match(csv, /15\.1/)
  assert.match(csv, /12\.0/)
  assert.equal(projects[0]!.score, 15.149)
  assert.deepEqual(parseHistory(csv), [
    { ...projects[0], score: 15.1 },
    projects[1]
  ])
  assert.equal(writeHistory(parseHistory(csv)), csv)
  for (const value of ['-1', 'Infinity', 'not-number'])
    assert.throws(() =>
      parseHistory(`github_id,score\nowner/invalid,${value}\n`)
    )
})

test('history preserves pandas timestamps and custom metadata but strips unknown CSV columns', () => {
  const timestamp = '2026-03-09 07:46:05+00:00'
  const projects = parseHistory(
    `Unnamed: 0,github_id,name,projectrank,star_count,monthly_downloads,created_at,extra_column,metadata\n0,owner/first,Case,10.0,,NaN,${timestamp},untouched,"{""nested"":{""values"":[1,true,null]}}"\n1,owner/second,case,-2,0,12,${timestamp},second,\n`
  )
  assert.deepEqual(projects, [
    {
      name: 'Case',
      github_id: 'owner/first',
      projectrank: 10,
      created_at: timestamp,
      metadata: { nested: { values: [1, true, null] } }
    },
    {
      name: 'case',
      github_id: 'owner/second',
      projectrank: -2,
      star_count: 0,
      monthly_downloads: 12,
      created_at: timestamp
    }
  ])
  assert.deepEqual(parseHistory(writeHistory(projects)), projects)
})

test('history strips prototype-named columns and safely preserves custom metadata', () => {
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype)
  for (const key of ['__proto__', 'constructor', 'toString']) {
    const projects = parseHistory(`github_id,${key}\nowner/example,legacy\n`)
    assert.deepEqual(projects, [{ github_id: 'owner/example' }])
    assert.ok(!Object.hasOwn(projects[0], key))
    assert.equal(Object.getPrototypeOf(projects[0]), Object.prototype)
    assert.deepEqual(parseHistory(writeHistory(projects)), projects)
  }
  const metadata = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":{"custom":1},"nested":{"value":2}}'
  )
  const projects: Project[] = [
    { github_id: 'owner/custom', name: 'Custom', metadata }
  ]
  const restored = parseHistory(writeHistory(projects))
  assert.deepEqual(restored[0].metadata, {
    constructor: { custom: 1 },
    nested: { value: 2 }
  })
  assert.ok(!Object.hasOwn(restored[0].metadata!, '__proto__'))
  assert.equal(Object.getPrototypeOf(restored[0].metadata), Object.prototype)
  assert.deepEqual(parseHistory(writeHistory(restored)), restored)
  assert.deepEqual(
    Object.getOwnPropertyDescriptors(Object.prototype),
    prototype
  )
})

test('CSV representation preserves active ID spellings and strips unknown column suffixes', () => {
  const projects = parseHistory(
    'github_id,name,npm_id,unknown_id,legacy_count,legacy_enabled,description\nowner/example,001,0002,003,0004,False,NaN\n'
  )
  assert.deepEqual(projects, [
    {
      name: '001',
      github_id: 'owner/example',
      npm_id: '0002',
      description: 'NaN'
    }
  ])
  assert.equal(
    writeHistory(parseHistory(writeHistory(projects))),
    writeHistory(projects)
  )
})

test('history rejects malformed supported fields and metadata', () => {
  const invalidFields = [
    ['show', 'maybe'],
    ['star_count', 'Infinity'],
    ['star_count', '-1'],
    ['created_at', 'not-a-date'],
    ['metadata', '[]'],
    ['labels', '{}'],
    ['labels', '"[1]"'],
    ['metadata', '"{""monthly_download_sources"":{""npm"":-1}}"'],
    ['metadata', '"{""monthly_download_sources"":{""npm"":""12""}}"'],
    ['metadata', '"{""monthly_download_sources"":[]}"'],
    ['metadata', '"{""commercial"":""yes""}"']
  ]
  for (const [field, value] of invalidFields) {
    const csv = `github_id,${field}\nowner/broken,${value}\n`
    assert.throws(() => parseHistory(csv), csv)
  }
})

test('history preserves signed ranks and historical shortened license URLs', () => {
  const projects: Project[] = [
    {
      name: 'Historical',
      github_id: 'owner/historical',
      projectrank: -3,
      license: 'https://bit.ly/old-license',
      license_url: 'https://git.io/old-source'
    }
  ]
  assert.deepEqual(parseHistory(writeHistory(projects)), projects)
})

test('history drops download sources unknown to the current version', () => {
  const csv =
    'github_id,metadata\nowner/example,"{""monthly_download_sources"":{""retired"":""obsolete"",""pypi"":7},""custom"":true}"\n'
  assert.deepEqual(parseHistory(csv)[0].metadata, {
    monthly_download_sources: { pypi: 7 },
    custom: true
  })
})

test('changes flatten eligible grouped children only, cap directions, skip >10, no mutation', () => {
  const visible: Project[] = [
    {
      name: 'Group',
      github_id: 'owner/group',
      group: true,
      projectrank: 10,
      projects: [
        { github_id: 'owner/child', name: 'Child', projectrank: 12 },
        {
          github_id: 'owner/excluded',
          name: 'Excluded',
          projectrank: 100,
          show: false
        }
      ]
    },
    { github_id: 'owner/up', name: 'Up', projectrank: 13 },
    { github_id: 'owner/down', name: 'Down', projectrank: 8 },
    { github_id: 'owner/down-second', name: 'Down second', projectrank: 9 },
    { github_id: 'owner/huge', name: 'Huge', projectrank: 21 },
    { github_id: 'owner/new', name: 'New', projectrank: 5 },
    { github_id: 'owner/resource', name: 'Resource', resource: true }
  ]
  const before = structuredClone(visible)
  const previous = ['group', 'child', 'up', 'down', 'down-second', 'huge'].map(
    (repo) => ({ github_id: `owner/${repo}`, projectrank: 10 })
  )
  const changes = getChanges(visible, previous, {
    ...defaultConfig,
    max_trending_projects: 1
  })
  assert.deepEqual(
    changes.added.map((project) => project.name),
    ['New']
  )
  assert.deepEqual(
    changes.up.map((project) => [project.name, project.trending]),
    [['Up', 3]]
  )
  assert.deepEqual(
    changes.down.map((project) => [project.name, project.trending]),
    [['Down', -2]]
  )
  assert.deepEqual(visible, before)
  assert.equal(changes.added[0]!.new_addition, true)
})

test('history leaves unset names empty and preserves explicit names', () => {
  assert.deepEqual(parseHistory('github_id\nOwner/Repo\n'), [
    { github_id: 'Owner/Repo' }
  ])
  const projects = [
    { github_id: 'Owner/Repo' },
    { github_id: 'Owner/Other', name: 'Owner/Other' }
  ]
  const csv = writeHistory(projects)
  assert.equal(
    csv,
    'name,projectrank,show,github_id\n,,,Owner/Repo\nOwner/Other,,,Owner/Other\n'
  )
  assert.deepEqual(parseHistory(csv), projects)
})

test('history skips rows without a GitHub ID regardless of the GitLab ID', () => {
  const csv =
    'github_id,gitlab_id,projectrank\n' +
    'lf-/nix-doc,,10\n' +
    ',owner/gitlab-only,20\n' +
    ',,25\n' +
    'lf-/nix-otel,owner/mirror,30\n'
  assert.deepEqual(parseHistory(csv), [
    { github_id: 'lf-/nix-doc', projectrank: 10 },
    { github_id: 'lf-/nix-otel', projectrank: 30 }
  ])
  assert.deepEqual(parseHistory('name\nNo GitHub column\n'), [])
  assert.deepEqual(parseHistory('github_id,name\n,No GitHub ID\n'), [])
})

test('legacy history rejects nonempty invalid GitHub IDs even with a GitLab ID', () => {
  for (const id of ['owner/repo/extra', 'https://github.com/owner/repo', ' ']) {
    assert.throws(
      () => parseHistory(`github_id,gitlab_id\n${id},owner/mirror\n`),
      /github_id/
    )
  }
})

test('changes match either previous GitHub ID column, regardless of name or case', () => {
  const previous = parseHistory(
    'github_id,updated_github_id,name,projectrank\n' +
      'owner/direct,,Old name,10\n' +
      'old/renamed,Current/Renamed,Renamed repository,12\n' +
      'old/unranked,current/unranked,Unranked,\n'
  )
  const changes = getChanges(
    [
      { github_id: 'OWNER/Direct', name: 'Different name', projectrank: 13 },
      { github_id: 'current/renamed', projectrank: 11 },
      { github_id: 'current/unranked', projectrank: 10 },
      { github_id: 'owner/new', name: 'Old name', projectrank: 10 }
    ],
    previous,
    defaultConfig
  )
  assert.deepEqual(
    changes.added.map(({ github_id }) => github_id),
    ['owner/new']
  )
  assert.deepEqual(
    changes.up.map(({ trending }) => trending),
    [3]
  )
  assert.deepEqual(
    changes.down.map(({ trending }) => trending),
    [-1]
  )
})
