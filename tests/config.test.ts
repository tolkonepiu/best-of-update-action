import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig, parseDocument } from '../src/config.ts'
import { z } from 'zod'
import {
  projectFields,
  projectSchema,
  yamlDateSchema
} from '../src/schemas/project.ts'

test('legacy defaults, render options and explicit zero/null are preserved', () => {
  assert.equal(defaultConfig.min_projectrank, 12)
  assert.equal(defaultConfig.min_stars, 100)
  assert.equal(defaultConfig.require_license, true)
  assert.equal(defaultConfig.allowed_licenses.length, 14)
  assert.ok(!defaultConfig.allowed_licenses.includes('CC0-1.0'))
  const parsed = parseDocument(`
configuration:
  project_dead_months: 0
  min_projectrank: 0
  min_stars: 0
  projects_history_folder: null
  markdown_header_file: header.md
  markdown_footer_file: footer.md
  require_homepage: false
projects: []
`)
  assert.equal(parsed.configuration.project_dead_months, 0)
  assert.equal(parsed.configuration.min_projectrank, 0)
  assert.equal(parsed.configuration.projects_history_folder, null)
  assert.equal(parsed.configuration.markdown_header_file, 'header.md')
  assert.deepEqual(parsed.categories, [{ category: 'others', title: 'Others' }])
})

test('ranking weights and caps accept finite nonnegative numbers and default independently', () => {
  const defaults = {
    projectrank_popularity_weight: 2,
    projectrank_adoption_weight: 1,
    projectrank_maintenance_weight: 1,
    projectrank_community_weight: 1,
    projectrank_quality_weight: 0.75,
    projectrank_maintenance_cap: 3,
    projectrank_community_cap: 2
  } as const
  for (const [key, value] of Object.entries(defaults)) {
    assert.equal(defaultConfig[key as keyof typeof defaults], value)
    for (const accepted of [0, 0.5, 10])
      assert.equal(
        parseDocument(`configuration: {${key}: ${accepted}}\nprojects: []`)
          .configuration[key as keyof typeof defaults],
        accepted
      )
    for (const rejected of ['-1', '.inf', '.nan', '"2"', 'null'])
      assert.throws(() =>
        parseDocument(`configuration: {${key}: ${rejected}}\nprojects: []`)
      )
  }
  assert.equal(
    parseDocument('projects: [{name: mono, monorepo: true, score: 1.25}]')
      .projects[0].monorepo,
    true
  )
  for (const field of ['monorepo: "true"', 'score: -1', 'score: "1"'])
    assert.throws(() => parseDocument(`projects: [{name: invalid, ${field}}]`))
})

test('homepage links and archived filtering are opt-in boolean options', () => {
  for (const key of ['use_homepage', 'hide_archived'] as const) {
    assert.equal(defaultConfig[key], false)
    assert.equal(parseDocument('projects: []').configuration[key], false)
    for (const value of [true, false])
      assert.equal(
        parseDocument(`configuration: {${key}: ${value}}\nprojects: []`)
          .configuration[key],
        value
      )
    for (const value of ['"true"', '1', 'null'])
      assert.throws(() =>
        parseDocument(`configuration: {${key}: ${value}}\nprojects: []`)
      )
  }
})

test('group IDs normalize once without rewriting package IDs or project names', () => {
  const parsed = parseDocument(`
projects:
  - name: Demo
    group: true
    group_id: MyGroup
  - name: demo
    group_id: MYGROUP
    npm_id: "@scope/package"
`)
  assert.equal(parsed.projects[0].group_id, 'mygroup')
  assert.equal(parsed.projects[1].group_id, 'mygroup')
  assert.equal(parsed.projects[0].name, 'Demo')
  assert.equal(parsed.projects[1].name, 'demo')
  assert.equal(parsed.projects[1].npm_id, '@scope/package')
  assert.throws(
    () =>
      parseDocument(
        'projects: [{name: a, group: true, group_id: Group}, {name: b, group: true, group_id: GROUP}]'
      ),
    /Duplicate group ID/
  )
})

test('parse boundary flattens nested groups, inherits IDs and defaults categories without changing input', () => {
  const text = `
projects:
  - name: Group
    group: true
    group_id: MyGroup
    projects:
      - name: Child
        github_id: Owner/Repo
        pypi_id: Foo__BAR
        projects:
          - name: Grandchild
      - name: Other group
        group: true
        group_id: OtherGroup
        projects:
          - name: Other child
`
  const parsed = parseDocument(text)
  assert.deepEqual(
    parsed.projects.map((p) => [p.name, p.group_id, p.category]),
    [
      ['Group', 'mygroup', 'others'],
      ['Child', 'mygroup', 'others'],
      ['Grandchild', 'mygroup', 'others'],
      ['Other group', 'othergroup', 'others'],
      ['Other child', 'othergroup', 'others']
    ]
  )
  assert.ok(parsed.projects.every((p) => !p.projects))
  assert.equal(parsed.projects[1].github_id, 'Owner/Repo')
  assert.equal(parsed.projects[1].pypi_id, 'Foo__BAR')
  assert.ok(text.includes('group_id: MyGroup'))
})

test('ignored groups and categories propagate once while unavailable groups do not ignore healthy children', () => {
  const parsed = parseDocument(`
categories: [{category: omitted, title: Omitted, ignore: true}]
projects:
  - group: true
    group_id: Ignored
    ignore: true
    star_count: invalid
  - name: Ignored child
    group_id: IGNORED
  - name: Category group
    group: true
    group_id: Category
    category: omitted
    projects: [{name: Category child}]
  - name: Unavailable group
    group: true
    group_id: Unavailable
    metadata: {github_unavailable: not_found}
    projects: [{name: Healthy child}]
`)
  for (const name of ['Ignored child', 'Category group', 'Category child'])
    assert.equal(parsed.projects.find((p) => p.name === name)?.ignore, true)
  assert.equal(
    parsed.projects.find((p) => p.name === 'Healthy child')?.ignore,
    undefined
  )
})

test('reject invalid YAML, roots, config and scalar types', () => {
  for (const text of [
    'projects: [',
    '[]',
    'null',
    'projects: {}',
    'projects: []\nprojects: []',
    'configuration: {min_star: 3}\nprojects: []',
    'configuration: null\nprojects: []',
    'categories: null\nprojects: []',
    'labels: null\nprojects: []',
    'configuration: {min_stars: -1}\nprojects: []',
    'configuration: {require_license: "false"}\nprojects: []',
    'configuration: {min_stars: .inf}\nprojects: []',
    'configuration: {allowed_licenses: MIT}\nprojects: []',
    'configuration: {sort_by: random}\nprojects: []',
    'projects: [{name: demo, star_count: -1}]',
    'projects: [{name: demo, star_count: "10"}]',
    'projects: [{name: demo, show: 1}]',
    'projects: [{name: demo, labels: python}]',
    'projects: [{name: demo, created_at: 2026-02-30}]',
    'projects: [{name: demo, updated_at: yesterday}]',
    'projects: [{name: demo, github_id: https://github.com/a/b}]',
    'projects: [{name: demo, github_id: a/b/c}]',
    'projects: [{name: demo, github_id: a/..}]',
    'projects: [{name: demo, updated_github_id: a/b/c}]'
  ])
    assert.throws(() => parseDocument(text), text)
})

test('schemas validate recursive records and typed metadata while preserving custom fields', () => {
  const project = projectSchema.parse({
    name: 'Group',
    group: true,
    group_id: 'MyGroup',
    projects: [
      { ignore: true, star_count: -1 },
      {
        name: 'Child',
        npm_id: '@scope/pkg',
        updated_at: '2026-12-03',
        metadata: { extra: { value: 1 } }
      }
    ],
    metadata: {
      monthly_download_sources: { npm: 15, pypi: 20 },
      dockerhub_star_contribution: 2,
      commercial: true,
      custom: { nested: 'value' }
    }
  })
  assert.equal(project.projects?.length, 1)
  assert.equal(project.projects?.[0].updated_at, '2026-12-03')
  assert.deepEqual(project.projects?.[0].metadata?.extra, { value: 1 })
  assert.equal(project.metadata?.monthly_download_sources?.npm, 15)
  assert.deepEqual(project.metadata?.custom, { nested: 'value' })
  for (const metadata of [
    { monthly_download_sources: { npm: -1 } },
    { monthly_download_sources: { npm: '15' } },
    { dockerhub_star_contribution: -1 },
    { commercial: 1 }
  ])
    assert.equal(
      projectSchema.safeParse({ name: 'demo', metadata }).success,
      false
    )
  assert.equal(
    projectSchema.safeParse({
      name: 'demo',
      projects: [{ name: 'child', star_count: -1 }]
    }).success,
    false
  )
  assert.equal(
    projectSchema.safeParse({ name: 'demo', custom_count: -1 }).success,
    false
  )
  assert.equal(
    projectSchema.safeParse({ name: 'demo', custom_at: 'yesterday' }).success,
    false
  )
})

test('history can reuse project fields without imposing YAML timestamp syntax', () => {
  const pandasDate = '2026-12-03 12:34:56+00:00'
  assert.equal(yamlDateSchema.safeParse(pandasDate).success, false)
  const historyFields = z.looseObject(
    projectFields(
      z.string().refine((value) => Number.isFinite(Date.parse(value)))
    )
  )
  const parsed = historyFields.parse({
    name: 'demo',
    created_at: pandasDate,
    custom_csv_column: 'preserved'
  })
  assert.equal(parsed.created_at, pandasDate)
  assert.equal(parsed.custom_csv_column, 'preserved')
  assert.equal(
    historyFields.safeParse({ name: 'demo', star_count: -1 }).success,
    false
  )
})

test('reject removed extensions with migration guidance', () => {
  assert.throws(
    () =>
      parseDocument(
        'configuration: {extension_script: custom.py}\nprojects: []'
      ),
    /removed.*TypeScript/
  )
})

test('reject unknown project fields at every nesting level', () => {
  for (const key of ['star_cout', 'extra', 'update_at']) {
    assert.throws(
      () => parseDocument(`projects: [{name: demo, ${key}: old}]`),
      /Unrecognized key/
    )
    assert.throws(
      () =>
        parseDocument(
          `projects: [{name: group, projects: [{name: child, ${key}: old}]}]`
        ),
      /Unrecognized key/
    )
  }
})

test('accept nonempty license identifiers and URLs without host restrictions', () => {
  for (const field of ['license', 'license_url'] as const) {
    for (const url of [
      'MIT',
      'https://example.com/LICENSE',
      'https://bit.ly/terms',
      'http://git.io/license',
      'https://BIT.LY./MIT'
    ]) {
      assert.equal(
        parseDocument(`projects: [{name: demo, ${field}: "${url}"}]`)
          .projects[0][field],
        url
      )
    }
    assert.throws(() =>
      parseDocument(`projects: [{name: demo, ${field}: " "}]`)
    )
  }
})

test('ignore projects before metadata validation; preserve extras without changing show/resource', () => {
  const parsed = parseDocument(`
projects:
  - ignore: true
    unknown_field: ignored
    star_count: -9
  - name: demo
    github_id: owner/repo
    show: true
    resource: true
    created_at: 2026-12-01T12:30:45Z
    license_scope: top-level
    license_note: Components have separate terms
    metadata:
      custom:
        nested: value
`)
  assert.equal(parsed.projects.length, 1)
  assert.equal(parsed.projects[0].show, true)
  assert.equal(parsed.projects[0].resource, true)
  assert.deepEqual(parsed.projects[0].metadata?.custom, { nested: 'value' })
  parsed.configuration.allowed_licenses.push('custom')
  assert.ok(!defaultConfig.allowed_licenses.includes('custom'))
})

test('reject duplicate identifiers and missing group/category/label references', () => {
  for (const text of [
    'projects: [{name: a}, {name: a}]',
    'projects: [{name: a, group: true}]',
    'projects: [{name: a, group_id: missing}]',
    'projects: [{name: a, group: true, group_id: g}, {name: b, group: true, group_id: g}]',
    'categories: [{category: a, title: A}, {category: a, title: B}]\nprojects: []',
    'labels: [{label: a}, {label: a}]\nprojects: []',
    'projects: [{name: a, category: missing}]',
    'projects: [{name: a, labels: [missing]}]'
  ])
    assert.throws(() => parseDocument(text), text)
  assert.equal(
    parseDocument(
      'projects: [{name: group, group: true, group_id: g}, {name: child, group_id: g}]'
    ).projects.length,
    2
  )
})
