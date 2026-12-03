import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig, parseDocument } from '../src/config.ts'
import {
  calculateProjectRank,
  groupProjects,
  prepareProjects as prepareFlatProjects,
  roundHalfEven,
  visibleProjects
} from '../src/projects.ts'
import type { Config, Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
const config: Config = {
  ...defaultConfig,
  min_projectrank: 0,
  min_stars: 0,
  min_description_length: 0,
  require_homepage: false,
  require_license: false,
  allowed_licenses: [],
  project_dead_months: 0
}

function prepareProjects(
  projects: Project[],
  config: Config,
  now?: Date
): Project[] {
  const document = parseDocument(
    JSON.stringify({
      projects,
      categories: [
        { category: 'skip', title: 'Skip', ignore: true },
        { category: 'one', title: 'One' }
      ]
    })
  )
  return prepareFlatProjects(document.projects, config, now)
}

test('exact legacy score contributions and Python ties-to-even', () => {
  const project: Project = {
    name: 'sample',
    homepage: 'https://example.org',
    description: 'Useful project',
    github_url: 'https://github.com/a/b',
    license: 'MIT',
    release_count: 2,
    latest_stable_release_number: '1.2.3',
    latest_stable_release_published_at: '2026-11-01',
    updated_at: '2026-11-01',
    created_at: '2020-01-01',
    dependent_project_count: 1000,
    star_count: 1000,
    fork_count: 1000,
    contributor_count: 1000,
    commit_count: 1000,
    watchers_count: 1000,
    greasy_fork_fan_score: 1000,
    closed_issue_count: 1000,
    monthly_downloads: 1000,
    recent_commit_count: 1000
  }
  assert.equal(calculateProjectRank(project, now), 35)
  const contributions: [keyof Project, number][] = [
    ['dependent_project_count', 5],
    ['star_count', 2],
    ['fork_count', 3],
    ['contributor_count', 2],
    ['commit_count', 2],
    ['watchers_count', 2],
    ['greasy_fork_fan_score', 2],
    ['closed_issue_count', 2],
    ['monthly_downloads', 2],
    ['recent_commit_count', 4]
  ]
  for (const [field, expected] of contributions)
    assert.equal(
      calculateProjectRank({ name: 'one', [field]: 1000 }, now),
      expected,
      field
    )
  assert.deepEqual(
    [0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5].map(roundHalfEven),
    [0, 2, 2, 4, 0, -2, -2]
  )
  assert.equal(calculateProjectRank({ name: 'missing' }, now), 0)
  assert.equal(
    calculateProjectRank(
      { name: 'zero', star_count: 0, watchers_count: 0 },
      now
    ),
    0
  )
  assert.equal(calculateProjectRank({ ...project, resource: true }, now), 0)
})

test('filters apply to zero values, resources, explicit show, and required fields', () => {
  const cases: [Project, Partial<Config>][] = [
    [{ name: 'zero', star_count: 0, show: true }, { min_stars: 1 }],
    [{ name: 'zero rank', projectrank: 0, show: true }, { min_projectrank: 1 }],
    [{ name: 'resource', resource: true }, { min_projectrank: 1 }],
    [{ name: 'homepage' }, { require_homepage: true }],
    [{ name: 'repo', homepage: 'https://example.org' }, { require_repo: true }],
    [{ name: 'license' }, { require_license: true }],
    [{ name: 'unknown', license: 'NOASSERTION' }, { require_license: true }],
    [
      { name: 'license filter', license: 'GPL-3.0' },
      { allowed_licenses: ['MIT'] }
    ],
    [
      { name: 'description', description: 'tiny' },
      { min_description_length: 10 }
    ],
    [{ name: 'dead', updated_at: '2025-01-01' }, { project_dead_months: 12 }],
    [{ name: 'hidden', show: false }, {}]
  ]
  for (const [project, overrides] of cases)
    assert.equal(
      prepareProjects([project], { ...config, ...overrides }, now)[0]!.show,
      false,
      project.name
    )
  assert.equal(
    prepareFlatProjects([{ name: 'ignored', ignore: true }], config, now)[0]!
      .show,
    false
  )
  assert.equal(
    prepareProjects(
      [{ name: 'unknown stars' }],
      { ...config, min_stars: 1 },
      now
    )[0]!.show,
    false
  )
  assert.equal(
    prepareProjects(
      [
        {
          name: 'disabled dead threshold',
          updated_at: '2000-01-01',
          star_count: 0,
          projectrank: 0
        }
      ],
      config,
      now
    )[0]!.show,
    true
  )
  assert.equal(
    prepareProjects(
      [{ name: 'GitHub', github_id: 'owner/repo' }],
      { ...config, require_repo: true },
      now
    )[0]!.show,
    true
  )
})

test('rank has a zero floor; unknown stars only satisfy a zero star threshold', () => {
  const result = prepareProjects(
    [
      { name: 'Unknown' },
      { name: 'Zero', projectrank: 0, star_count: 0 },
      { name: 'Negative', projectrank: -5, star_count: 0 }
    ],
    config,
    now
  )
  assert.deepEqual(
    result.map((project) => [project.name, project.projectrank, project.show]),
    [
      ['Unknown', 0, true],
      ['Zero', 0, true],
      ['Negative', 0, true]
    ]
  )
  assert.equal(result[0]!.star_count, undefined)
  assert.equal(
    prepareProjects(
      [{ name: 'Known zero', projectrank: 0, star_count: 0 }],
      { ...config, min_stars: 1 },
      now
    )[0]!.show,
    false
  )
})

test('optional absent license bypasses allowlist, but present unknown/custom licenses do not', () => {
  const result = prepareProjects(
    [
      { name: 'Absent' },
      { name: 'Unknown', license: 'NOASSERTION' },
      { name: 'Custom', license: 'https://example.org/license' },
      { name: 'Allowed', license: 'MIT' }
    ],
    { ...config, require_license: false, allowed_licenses: ['MIT'] },
    now
  )
  assert.equal(result.find((project) => project.name === 'Absent')!.show, true)
  assert.equal(
    result.find((project) => project.name === 'Unknown')!.show,
    false
  )
  assert.equal(result.find((project) => project.name === 'Custom')!.show, false)
  assert.equal(result.find((project) => project.name === 'Allowed')!.show, true)
})

test('SPDX AND requires all terms, OR accepts an allowed alternative', () => {
  const result = prepareProjects(
    [
      { name: 'and', license: 'MIT AND Apache-2.0' },
      { name: 'or', license: 'MIT OR Apache-2.0' }
    ],
    { ...config, allowed_licenses: ['MIT'] },
    now
  )
  assert.equal(result.find((project) => project.name === 'and')!.show, false)
  assert.equal(result.find((project) => project.name === 'or')!.show, true)
})

test('group sums once, oldest/newest dates, case-insensitive refs and eligible children only', () => {
  const input: Project[] = [
    {
      name: 'Group',
      group: true,
      group_id: 'ABC',
      projectrank: 100,
      projects: [
        {
          name: 'Nested',
          monthly_downloads: 7,
          created_at: '2020-01-01',
          updated_at: '2026-11-01'
        }
      ]
    },
    {
      name: 'Child',
      group_id: 'aBc',
      monthly_downloads: 11,
      created_at: '2021-01-01',
      updated_at: '2026-12-01'
    },
    { name: 'Excluded', group_id: 'abc', monthly_downloads: 3, show: false },
    { name: 'Ignored category', category: 'skip' }
  ]
  const result = prepareProjects(input, config, now)
  const group = result.find((project) => project.group)!
  assert.equal(group.monthly_downloads, 21)
  assert.equal(group.projectrank, 100)
  assert.equal(group.created_at, '2020-01-01')
  assert.equal(group.updated_at, '2026-12-01')
  assert.equal(result.length, 5)
  assert.equal(input[0]!.monthly_downloads, undefined)
  const visible = visibleProjects(groupProjects(result))
  assert.deepEqual(
    visible.map((project) => project.name),
    ['Group']
  )
  assert.deepEqual(
    visible[0]!.projects!.map((project) => project.name).sort(),
    ['Child', 'Nested']
  )
  assert.throws(
    () => prepareProjects([{ name: 'missing', group_id: 'no' }], config),
    /Missing group/
  )
  assert.deepEqual(
    prepareProjects([{ name: 'Same' }, { name: 'same' }], config).map(
      (project) => project.name
    ),
    ['Same', 'same']
  )
  assert.throws(
    () => prepareProjects([{ name: 'Same' }, { name: 'Same' }], config),
    /Duplicate/
  )
})

test('category tiers use interpolated 90/60 percentiles and sorting honors stars', () => {
  const input = [10, 20, 30, 40, 50].map((projectrank, index) => ({
    name: String(index),
    projectrank,
    category: 'one',
    star_count: 5 - index
  }))
  const result = prepareProjects(input, config, now)
  assert.deepEqual(
    result.map((project) => project.projectrank_placing),
    [1, 2, 3, 3, 3]
  )
  assert.deepEqual(
    prepareProjects(input, { ...config, sort_by: 'star_count' }, now).map(
      (project) => project.name
    ),
    ['0', '1', '2', '3', '4']
  )
})

test('confirmed missing repositories stay auditable without rank, visibility, or percentile participation', () => {
  const missing: Project = {
    name: 'Missing',
    github_id: 'example/missing',
    show: true,
    projectrank: 99,
    projectrank_placing: 1,
    trending: -3,
    new_addition: true,
    description: 'Manual description',
    monthly_downloads: 23,
    metadata: { github_unavailable: 'not_found' }
  }
  const original = structuredClone(missing)
  const healthy = [10, 20, 30, 40, 50].map((projectrank) => ({
    name: `Healthy ${projectrank}`,
    projectrank
  }))
  const result = prepareProjects([missing, ...healthy], config, now)
  const row = result.find((project) => project.name === missing.name)!
  assert.equal(row.github_id, missing.github_id)
  assert.equal(row.description, missing.description)
  assert.equal(row.monthly_downloads, 23)
  assert.equal(row.star_count, undefined)
  assert.equal(row.commit_count, undefined)
  for (const key of [
    'projectrank',
    'projectrank_placing',
    'trending',
    'new_addition'
  ])
    assert.ok(!Object.hasOwn(row, key), key)
  assert.equal(row.show, false)
  assert.equal(row.metadata?.github_unavailable, 'not_found')
  assert.deepEqual(
    result
      .filter((project) => project !== row)
      .map((project) => project.projectrank_placing),
    [1, 2, 3, 3, 3]
  )
  assert.ok(
    !visibleProjects(groupProjects(result)).some(
      (project) => project.name === missing.name
    )
  )
  assert.deepEqual(missing, original)
  const recovered = prepareProjects(
    [{ ...missing, metadata: {}, star_count: 123 }],
    config,
    now
  )[0]!
  assert.equal(recovered.show, true)
  assert.equal(recovered.projectrank, 99)
})

for (const status of ['not_found', 'blocked'] as const) {
  test(`groups skip only ${status} members, preserve source fields, and recover`, () => {
    const input: Project[] = [
      {
        name: 'Collection',
        group: true,
        group_id: 'COLLECTION',
        projectrank: 99,
        show: true,
        monthly_downloads: 7,
        created_at: '2021-01-01',
        updated_at: '2021-02-01',
        metadata: { commercial: true },
        projects: [
          {
            name: 'Healthy member',
            star_count: 123,
            monthly_downloads: 11,
            created_at: '2020-01-01',
            updated_at: '2026-12-01',
            last_commit_pushed_at: '2026-12-01',
            latest_stable_release_published_at: '2026-12-01'
          },
          {
            name: 'Missing member',
            github_id: 'example/missing',
            star_count: 999,
            monthly_downloads: 999,
            created_at: '2000-01-01',
            updated_at: '2026-12-03',
            metadata: { github_unavailable: status }
          }
        ]
      }
    ]
    const original = structuredClone(input)
    const result = prepareProjects(input, config, now)
    const group = result.find((project) => project.group)!
    assert.equal(result.length, 3)
    assert.equal(group.metadata?.commercial, true)
    assert.equal(group.monthly_downloads, 18)
    assert.equal(group.star_count, 123)
    assert.equal(group.created_at, '2020-01-01')
    assert.equal(group.updated_at, '2026-12-01')
    assert.equal(group.last_commit_pushed_at, '2026-12-01')
    assert.equal(group.latest_stable_release_published_at, '2026-12-01')
    assert.equal(group.projectrank, 99)
    assert.equal(group.show, true)
    assert.equal(
      result.find((project) => project.name === 'Healthy member')!.show,
      true
    )
    const visible = visibleProjects(groupProjects(result))
    assert.deepEqual(
      visible.map((project) => project.name),
      ['Collection']
    )
    assert.deepEqual(
      visible[0]!.projects!.map((project) => project.name),
      ['Healthy member']
    )
    const missing = result.find((project) => project.name === 'Missing member')!
    assert.equal(missing.star_count, 999)
    assert.equal(missing.monthly_downloads, 999)
    assert.equal(missing.projectrank, undefined)
    assert.equal(missing.show, false)
    assert.deepEqual(input, original)

    delete input[0]!.projects![1]!.metadata!.github_unavailable
    const recovered = prepareProjects(input, config, now).find(
      (project) => project.group
    )!
    assert.equal(recovered.star_count, 1122)
    assert.equal(recovered.monthly_downloads, 1017)
    assert.equal(recovered.created_at, '2000-01-01')
    assert.equal(recovered.updated_at, '2026-12-03')
    assert.equal(recovered.projectrank, 99)
    assert.equal(recovered.show, true)
  })
}

test('archived repositories remain eligible under the existing filters', () => {
  const [project] = prepareProjects(
    [{ name: 'Archived', archived: true }],
    config,
    now
  )
  assert.equal(project!.show, true)
  assert.equal(project!.projectrank, 0)
})

test('hide_archived filters only true archive status, including resources and groups', () => {
  const input: Project[] = [
    { name: 'Archived', archived: true, show: true },
    { name: 'Active', archived: false },
    { name: 'Unknown' },
    { name: 'Resource', resource: true, archived: true },
    {
      name: 'Group',
      group: true,
      group_id: 'g',
      projects: [
        { name: 'Archived child', archived: true, star_count: 7 },
        { name: 'Active child', archived: false, star_count: 3 }
      ]
    },
    {
      name: 'Archived heading',
      group: true,
      group_id: 'a',
      archived: true,
      projects: [{ name: 'Hidden with heading' }]
    }
  ]
  const defaults = prepareProjects(input, config, now)
  assert.ok(defaults.every((project) => project.show))
  const filtered = prepareProjects(
    input,
    { ...config, hide_archived: true },
    now
  )
  for (const project of filtered)
    assert.equal(project.show, project.archived !== true, project.name)
  const group = filtered.find((project) => project.name === 'Group')!
  assert.equal(group.star_count, 10)
  assert.equal(
    group.projectrank,
    defaults.find((project) => project.name === 'Group')!.projectrank
  )
  const visible = visibleProjects(groupProjects(filtered))
  assert.deepEqual(visible.map((project) => project.name).sort(), [
    'Active',
    'Group',
    'Unknown'
  ])
  assert.deepEqual(
    visible
      .find((project) => project.group)!
      .projects!.map((project) => project.name),
    ['Active child']
  )
})

test('ordinary hidden group headings still hide their members', () => {
  const result = prepareProjects(
    [
      {
        name: 'Hidden group',
        group: true,
        group_id: 'hidden',
        show: false,
        projects: [{ name: 'Healthy member', star_count: 123 }]
      }
    ],
    config,
    now
  )
  assert.deepEqual(visibleProjects(groupProjects(result)), [])
})

for (const status of ['not_found', 'blocked'] as const) {
  test(`a ${status} group heading is skipped without hiding healthy members`, () => {
    const result = prepareProjects(
      [
        {
          name: 'Missing group',
          group: true,
          group_id: 'missing',
          projectrank: 99,
          metadata: { github_unavailable: status },
          projects: [{ name: 'Healthy member', star_count: 123 }]
        }
      ],
      config,
      now
    )
    const group = result.find((project) => project.group)!
    assert.equal(group.star_count, undefined)
    assert.equal(group.projectrank, undefined)
    assert.equal(group.show, false)
    assert.deepEqual(
      visibleProjects(groupProjects(result)).map((project) => project.name),
      ['Healthy member']
    )
  })
}
