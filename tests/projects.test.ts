import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/document/configuration.ts'
import { parseDocument } from '../src/document/parse.ts'
import { calculateProjectScore } from '../src/ranking/projectrank.ts'
import {
  groupProjects,
  prepareProjects as prepareFlatProjects,
  visibleProjects
} from '../src/ranking/projects.ts'
import type { Config, Project } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
const config: Config = {
  ...defaultConfig,
  min_projectrank: 0,
  min_stars: 0,
  min_description_length: 0,
  require_license: false,
  allowed_licenses: [],
  project_dead_months: 0
}

function approximately(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≈ ${expected}`)
}

function preparedRank(project: Project): number | undefined {
  return prepareFlatProjects([project], defaultConfig, now)[0]!.projectrank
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
        { category: 'skip', title: 'Skip' },
        { category: 'one', title: 'One' }
      ]
    })
  )
  return prepareFlatProjects(document.projects, config, now)
}

test('grouped fractional score matches the formula and rounds only the final rank', () => {
  const project: Project = {
    name: 'sample',
    github_id: 'example/sample',
    homepage: 'https://example.org',
    description: 'Useful project',
    github_url: 'https://github.com/a/b',
    license: 'MIT',
    release_count: 2,
    latest_stable_release_number: '1.2.3',
    latest_stable_release_published_at: '2026-11-01',
    last_commit_pushed_at: '2026-11-01',
    created_at: '2020-01-01',
    dependent_project_count: 1000,
    star_count: 1000,
    fork_count: 1000,
    contributor_count: 1000,
    commit_count: 1000,
    watchers_count: 1000,
    closed_issue_count: 1000,
    monthly_downloads: 1000,
    recent_commit_count: 1000
  }
  const expected =
    0.645 * (3 * Math.log1p(1000) + Math.log1p(2000) + 3 + 2 + 0.75 * 8)
  approximately(calculateProjectScore(project, now), expected)
  assert.equal(preparedRank(project), Math.round(expected))
  approximately(
    calculateProjectScore({ ...project, commit_count: 0 }, now),
    expected
  )
  assert.equal(
    preparedRank({ github_id: 'example/missing', name: 'missing' }),
    0
  )
  assert.equal(
    preparedRank({
      github_id: 'example/zero',
      name: 'zero',
      star_count: 0,
      watchers_count: 0
    }),
    0
  )
  assert.equal(preparedRank({ ...project, resource: true }), 0)
})

test('unknown and measured zero metrics have no penalties; activity and monorepos are capped', () => {
  const zero: Project = {
    name: 'zero',
    github_id: 'example/zero',
    star_count: 0,
    fork_count: 0,
    watchers_count: 0,
    contributor_count: 0,
    recent_commit_count: 0,
    closed_issue_count: 0,
    dependent_project_count: 0,
    monthly_downloads: 0
  }
  assert.equal(calculateProjectScore(zero, now), 0)
  assert.equal(
    calculateProjectScore(
      { github_id: 'example/unknown', name: 'unknown' },
      now
    ),
    0
  )
  const active = {
    name: 'active',
    github_id: 'example/active',
    recent_commit_count: 1e9,
    closed_issue_count: 1e9,
    contributor_count: 1e9
  }
  assert.equal(calculateProjectScore(active, now), 0.645 * 5)
  assert.equal(
    calculateProjectScore({ ...active, monorepo: true }, now),
    0.645 * 1.5
  )
  assert.equal(
    calculateProjectScore(active, now, {
      ...config,
      projectrank_maintenance_cap: 1,
      projectrank_community_cap: 0.5
    }),
    0.645 * 1.5
  )
})

test('GitHub contributor overflow grants the configured community maximum without a count', () => {
  const project: Project = {
    github_id: 'example/overflow',
    metadata: {
      github_contributors_overflow: {
        repository_id: 'R_example',
        checked_at: now.toISOString()
      }
    }
  }
  const custom = { ...config, projectrank_community_cap: 5 }
  assert.equal(calculateProjectScore(project, now, custom), 0.645 * 5)
  assert.equal(calculateProjectScore({ ...project, monorepo: true }, now), 0)
})

test('adoption counts registry sources once, excludes GitHub when a registry is known, and retains dependents', () => {
  const score = (project: Partial<Project>) =>
    calculateProjectScore(
      { github_id: 'example/downloads', name: 'downloads', ...project },
      now
    ) / 0.645
  const github = { monthly_download_sources: { github: 1000 } }
  approximately(
    score({ metadata: github, monthly_downloads: 1000 }),
    0.5 * Math.log1p(1000)
  )
  approximately(
    score({
      monthly_downloads: 1030,
      npm_monthly_downloads: 10,
      metadata: {
        monthly_download_sources: { github: 1000, npm: 10, pypi: 20 }
      },
      dependent_project_count: 5
    }),
    Math.log1p(35)
  )
  assert.equal(
    score({
      monthly_downloads: 1000,
      metadata: { monthly_download_sources: { github: 1000, npm: 0 } }
    }),
    0
  )
  approximately(
    score({ metadata: github, dependent_project_count: 5 }),
    Math.log1p(5)
  )
  approximately(
    score({
      npm_monthly_downloads: 10,
      pypi_monthly_downloads: 20
    }),
    Math.log1p(30)
  )
  approximately(score({ monthly_downloads: 25 }), Math.log1p(25))
  approximately(
    score({
      monthly_downloads: 1035,
      metadata: { monthly_download_sources: { github: 1000, npm: 30 } }
    }),
    Math.log1p(35)
  )
  approximately(
    score({
      metadata: {
        monthly_download_sources: { dockerhub: 30, github: 1000 }
      }
    }),
    Math.log1p(30)
  )
})

test('quality bonuses reject fallback homepages and unknown licenses, and use default-branch maintenance', () => {
  const bonus = 0.645 * 0.75
  const score = (project: Partial<Project>) =>
    calculateProjectScore(
      { github_id: 'example/quality', name: 'quality', ...project },
      now
    )
  assert.equal(
    score({
      homepage: 'https://github.com/a/b',
      github_url: 'https://github.com/a/b'
    }),
    0
  )
  assert.equal(score({ homepage: 'https://example.org' }), bonus)
  for (const license of [
    'NOASSERTION',
    'https://example.org/license',
    'invalid'
  ])
    assert.equal(score({ license }), 0)
  assert.equal(score({ license: 'MIT' }), bonus * 2)
  assert.equal(score({ license: 'GPL-3.0' }), bonus)
  for (const latest_stable_release_number of [
    'agent-v2.4.366',
    'pkg@1.2.3',
    'v1.2.3'
  ])
    assert.equal(score({ latest_stable_release_number }), bonus)
  for (const latest_stable_release_number of ['1', '1.2', 'latest'])
    assert.equal(score({ latest_stable_release_number }), 0)
  assert.equal(
    score({ updated_at: '2026-12-01', last_commit_pushed_at: '2025-01-01' }),
    0
  )
  assert.equal(score({ last_commit_pushed_at: '2026-10-01' }), bonus)
  assert.equal(score({ last_commit_pushed_at: '2026-09-01' }), 0)
  assert.equal(
    score({ latest_stable_release_published_at: '2026-07-01' }),
    bonus
  )
  assert.equal(score({ latest_stable_release_published_at: '2026-06-01' }), 0)
  assert.equal(score({ created_at: '2026-06-01' }), bonus)
  for (const field of [
    'last_commit_pushed_at',
    'latest_stable_release_published_at',
    'created_at'
  ])
    assert.equal(score({ [field]: '2027-01-01' }), 0)
})

test('all group weights affect the score and can independently disable a signal', () => {
  const project: Project = {
    name: 'weighted',
    github_id: 'example/weighted',
    star_count: 100,
    npm_monthly_downloads: 100,
    recent_commit_count: 100,
    contributor_count: 100,
    license: 'MIT'
  }
  const weights = [
    'projectrank_popularity_weight',
    'projectrank_adoption_weight',
    'projectrank_maintenance_weight',
    'projectrank_community_weight',
    'projectrank_quality_weight'
  ] as const
  const disabled = { ...config }
  for (const key of weights) disabled[key] = 0
  assert.equal(calculateProjectScore(project, now, disabled), 0)
  const expected = [
    Math.log1p(100),
    Math.log1p(100),
    0.5 * Math.log1p(100),
    2,
    2
  ]
  for (const [index, key] of weights.entries()) {
    assert.equal(
      calculateProjectScore(project, now, { ...disabled, [key]: 1 }),
      0.645 * expected[index]!
    )
  }
})

test('rank sorting uses full precision, manual floors, and integer filtering rather than stored CSV score', () => {
  const projects: Project[] = [
    { github_id: 'example/stars', name: 'stars', star_count: 10, score: 1000 },
    { github_id: 'example/forks', name: 'forks', star_count: 9, fork_count: 1 },
    { github_id: 'example/manual', name: 'manual', projectrank: 20 },
    {
      github_id: 'example/resource',
      name: 'resource',
      resource: true,
      projectrank: 99,
      score: 99
    }
  ]
  const original = structuredClone(projects)
  const result = prepareFlatProjects(projects, config, now)
  assert.deepEqual(
    result.map((p) => p.name),
    ['resource', 'manual', 'forks', 'stars']
  )
  const stars = result.find((p) => p.name === 'stars')!
  const forks = result.find((p) => p.name === 'forks')!
  assert.equal(stars.projectrank, forks.projectrank)
  assert.ok(forks.score! > stars.score!)
  assert.equal(result[1]!.score, 20)
  assert.equal(result[0]!.score, 0)
  assert.equal(result[0]!.projectrank, 0)
  assert.deepEqual(projects, original)
  const threshold = prepareFlatProjects(
    [{ github_id: 'example/round', name: 'round', star_count: 8 }],
    {
      ...config,
      min_projectrank: 3
    },
    now
  )[0]!
  assert.ok(threshold.score! < 3)
  assert.equal(threshold.projectrank, 3)
  assert.equal(threshold.show, true)
  assert.deepEqual(
    prepareFlatProjects(
      projects,
      { ...config, sort_by: 'star_count' },
      now
    ).map((p) => p.name),
    ['resource', 'stars', 'forks', 'manual']
  )
})

test('small categories use global score percentiles, categories of ten use local percentiles', () => {
  const large = Array.from({ length: 10 }, (_, index) => ({
    name: `large-${index}`,
    github_id: `example/large-${index}`,
    category: 'large',
    projectrank: 20 + index
  }))
  const small = [
    {
      github_id: 'example/singleton',
      name: 'singleton',
      category: 'small',
      projectrank: 10
    }
  ]
  const result = prepareFlatProjects([...large, ...small], config, now)
  assert.equal(
    result.find((p) => p.name === 'singleton')!.projectrank_placing,
    3
  )
  assert.equal(result.find((p) => p.name === 'large-9')!.projectrank_placing, 1)
  assert.equal(result.find((p) => p.name === 'large-6')!.projectrank_placing, 2)
  assert.equal(result.find((p) => p.name === 'large-5')!.projectrank_placing, 3)
  assert.deepEqual(prepareFlatProjects([], config, now), [])
})

test('sorting and placing retain differences hidden by both integer rank and one-decimal CSV precision', () => {
  const result = prepareFlatProjects(
    [
      {
        github_id: 'example/more-stars',
        name: 'more-stars',
        star_count: 1001,
        fork_count: 1000
      },
      {
        github_id: 'example/more-forks',
        name: 'more-forks',
        star_count: 1000,
        fork_count: 1005
      }
    ],
    config,
    now
  )
  assert.equal(result[0]!.name, 'more-forks')
  assert.equal(result[0]!.projectrank, result[1]!.projectrank)
  assert.equal(result[0]!.score!.toFixed(1), result[1]!.score!.toFixed(1))
  assert.ok(result[0]!.score! > result[1]!.score!)
  assert.deepEqual(
    result.map((p) => p.projectrank_placing),
    [1, 3]
  )
})

test('group adoption retains registry and GitHub source identities without mutating input', () => {
  const input: Project[] = [
    { github_id: 'example/group', name: 'Group', group: true, group_id: 'g' },
    {
      name: 'registry',
      github_id: 'example/registry',
      group_id: 'g',
      monthly_downloads: 10,
      metadata: { monthly_download_sources: { npm: 10 } }
    },
    {
      name: 'github',
      github_id: 'example/github',
      group_id: 'g',
      monthly_downloads: 1000,
      metadata: { monthly_download_sources: { github: 1000 } }
    }
  ]
  const original = structuredClone(input)
  const result = prepareFlatProjects(input, config, now)
  const group = result.find((p) => p.group)!
  assert.equal(group.score, 0.645 * Math.log1p(10))
  assert.equal(group.monthly_downloads, 1010)
  assert.deepEqual(group.metadata?.monthly_download_sources, {
    npm: 10,
    github: 1000
  })
  assert.deepEqual(input, original)
})

test('filters apply to zero values, resources, explicit show, and required fields', () => {
  const cases: [Project, Partial<Config>][] = [
    [
      { github_id: 'example/zero', name: 'zero', star_count: 0, show: true },
      { min_stars: 1 }
    ],
    [
      {
        github_id: 'example/zero-rank',
        name: 'zero rank',
        projectrank: 0,
        show: true
      },
      { min_projectrank: 1 }
    ],
    [
      { github_id: 'example/resource', name: 'resource', resource: true },
      { min_projectrank: 1 }
    ],
    [
      { github_id: 'example/license', name: 'license' },
      { require_license: true }
    ],
    [
      { github_id: 'example/unknown', name: 'unknown', license: 'NOASSERTION' },
      { require_license: true }
    ],
    [
      {
        github_id: 'example/license-filter',
        name: 'license filter',
        license: 'GPL-3.0'
      },
      { allowed_licenses: ['MIT'] }
    ],
    [
      {
        github_id: 'example/description',
        name: 'description',
        description: 'tiny'
      },
      { min_description_length: 10 }
    ],
    [
      { github_id: 'example/dead', name: 'dead', updated_at: '2025-01-01' },
      { project_dead_months: 12 }
    ],
    [{ github_id: 'example/hidden', name: 'hidden', show: false }, {}]
  ]
  for (const [project, overrides] of cases)
    assert.equal(
      prepareFlatProjects([project], { ...config, ...overrides }, now)[0]!.show,
      false,
      project.name
    )
  assert.equal(
    prepareProjects(
      [{ github_id: 'example/unknown-stars', name: 'unknown stars' }],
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
          github_id: 'example/disabled-dead-threshold',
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
})

test('rank has a zero floor; unknown stars only satisfy a zero star threshold', () => {
  const result = prepareProjects(
    [
      { github_id: 'example/unknown', name: 'Unknown' },
      {
        github_id: 'example/zero',
        name: 'Zero',
        projectrank: 0,
        star_count: 0
      },
      {
        github_id: 'example/negative',
        name: 'Negative',
        projectrank: -5,
        star_count: 0
      }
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
      [
        {
          github_id: 'example/known-zero',
          name: 'Known zero',
          projectrank: 0,
          star_count: 0
        }
      ],
      { ...config, min_stars: 1 },
      now
    )[0]!.show,
    false
  )
})

test('optional absent license bypasses allowlist, but present unknown/custom licenses do not', () => {
  const result = prepareFlatProjects(
    [
      { github_id: 'example/absent', name: 'Absent' },
      { github_id: 'example/unknown', name: 'Unknown', license: 'NOASSERTION' },
      {
        github_id: 'example/custom',
        name: 'Custom',
        license: 'https://example.org/license'
      },
      { github_id: 'example/allowed', name: 'Allowed', license: 'MIT' }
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
  const result = prepareFlatProjects(
    [
      { github_id: 'example/and', name: 'and', license: 'MIT AND Apache-2.0' },
      { github_id: 'example/or', name: 'or', license: 'MIT OR Apache-2.0' }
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
      github_id: 'example/group',
      group: true,
      group_id: 'ABC',
      projectrank: 100,
      projects: [
        {
          name: 'Nested',
          github_id: 'example/nested',
          monthly_downloads: 7,
          created_at: '2020-01-01',
          updated_at: '2026-11-01'
        }
      ]
    },
    {
      name: 'Child',
      github_id: 'example/child',
      group_id: 'aBc',
      monthly_downloads: 11,
      created_at: '2021-01-01',
      updated_at: '2026-12-01'
    },
    {
      github_id: 'example/excluded',
      name: 'Excluded',
      group_id: 'abc',
      monthly_downloads: 3,
      show: false
    },
    {
      github_id: 'example/other-category',
      name: 'Other category',
      category: 'skip'
    }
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
    ['Group', 'Other category']
  )
  assert.deepEqual(
    visible[0]!.projects!.map((project) => project.name).sort(),
    ['Child', 'Nested']
  )
  assert.throws(
    () =>
      prepareProjects(
        [{ github_id: 'example/missing', name: 'missing', group_id: 'no' }],
        config
      ),
    /Missing group/
  )
  assert.deepEqual(
    prepareProjects(
      [
        { github_id: 'example/first', name: 'Same' },
        { github_id: 'example/second', name: 'same' }
      ],
      config
    ).map((project) => project.name),
    ['Same', 'same']
  )
  assert.throws(
    () =>
      prepareProjects(
        [
          { github_id: 'example/same', name: 'First' },
          { github_id: 'EXAMPLE/SAME', name: 'Second' }
        ],
        config
      ),
    /Duplicate/
  )
})

test('category tiers use interpolated 90/60 percentiles and sorting honors stars', () => {
  const input = [10, 20, 30, 40, 50].map((projectrank, index) => ({
    name: String(index),
    github_id: `example/project-${index}`,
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
    score: 99,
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
    github_id: `example/healthy-${projectrank}`,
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
    'score',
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
        github_id: 'example/collection',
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
            github_id: 'example/healthy-member',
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
    [{ github_id: 'example/archived', name: 'Archived', archived: true }],
    config,
    now
  )
  assert.equal(project!.show, true)
  assert.equal(project!.projectrank, 0)
})

test('hide_archived filters only true archive status, including resources and groups', () => {
  const input: Project[] = [
    {
      github_id: 'example/archived',
      name: 'Archived',
      archived: true,
      show: true
    },
    { github_id: 'example/active', name: 'Active', archived: false },
    { github_id: 'example/unknown', name: 'Unknown' },
    {
      github_id: 'example/resource',
      name: 'Resource',
      resource: true,
      archived: true
    },
    {
      name: 'Group',
      github_id: 'example/group',
      group: true,
      group_id: 'g',
      projects: [
        {
          github_id: 'example/archived-child',
          name: 'Archived child',
          archived: true,
          star_count: 7
        },
        {
          github_id: 'example/active-child',
          name: 'Active child',
          archived: false,
          star_count: 3
        }
      ]
    },
    {
      name: 'Archived heading',
      github_id: 'example/archived-heading',
      group: true,
      group_id: 'a',
      archived: true,
      projects: [
        {
          github_id: 'example/hidden-with-heading',
          name: 'Hidden with heading'
        }
      ]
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
        github_id: 'example/hidden-group',
        group: true,
        group_id: 'hidden',
        show: false,
        projects: [
          {
            github_id: 'example/healthy-member',
            name: 'Healthy member',
            star_count: 123
          }
        ]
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
          github_id: 'example/missing-group',
          group: true,
          group_id: 'missing',
          projectrank: 99,
          metadata: { github_unavailable: status },
          projects: [
            {
              github_id: 'example/healthy-member',
              name: 'Healthy member',
              star_count: 123
            }
          ]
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
