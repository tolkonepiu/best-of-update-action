import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/document/configuration.ts'
import { parseDocument } from '../src/document/parse.ts'
import {
  historyRecordSchema,
  projectFieldsSchema,
  projectSchema,
  yamlDateSchema
} from '../src/document/project.ts'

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
    parseDocument(
      'projects: [{github_id: owner/mono, monorepo: true, score: 1.25}]'
    ).projects[0].monorepo,
    true
  )
  for (const field of ['monorepo: "true"', 'score: -1', 'score: "1"'])
    assert.throws(() =>
      parseDocument(`projects: [{github_id: owner/repo, ${field}}]`)
    )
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

test('group IDs normalize once without rewriting DockerHub IDs or project names', () => {
  const parsed = parseDocument(`
projects:
  - name: Demo
    github_id: owner/group
    group: true
    group_id: MyGroup
  - name: demo
    github_id: owner/demo
    group_id: MYGROUP
    dockerhub_id: "Owner/Image"
`)
  assert.equal(parsed.projects[0].group_id, 'mygroup')
  assert.equal(parsed.projects[1].group_id, 'mygroup')
  assert.equal(parsed.projects[0].name, 'Demo')
  assert.equal(parsed.projects[1].name, 'demo')
  assert.equal(parsed.projects[1].dockerhub_id, 'Owner/Image')
  assert.throws(
    () =>
      parseDocument(
        'projects: [{github_id: owner/a, group: true, group_id: Group}, {github_id: owner/b, group: true, group_id: GROUP}]'
      ),
    /Duplicate group ID/
  )
})

test('parse boundary flattens nested groups, inherits IDs and defaults categories without changing input', () => {
  const text = `
projects:
  - name: Group
    github_id: owner/group
    group: true
    group_id: MyGroup
    projects:
      - name: Child
        github_id: Owner/Repo
        dockerhub_id: Owner/Image
        projects:
          - name: Grandchild
            github_id: owner/grandchild
      - name: Other group
        github_id: owner/other-group
        group: true
        group_id: OtherGroup
        projects:
          - name: Other child
            github_id: owner/other-child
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
  assert.equal(parsed.projects[1].dockerhub_id, 'Owner/Image')
  assert.ok(text.includes('group_id: MyGroup'))
})

test('reject unknown fields on groups, categories and labels', () => {
  for (const text of [
    'projects: [{github_id: owner/group, group: true, group_id: g, unknown_key: true}]',
    'categories: [{category: demo, title: Demo, unknown_key: true}]\nprojects: []',
    'labels: [{label: demo, unknown_key: true}]\nprojects: []'
  ])
    assert.throws(() => parseDocument(text), /Unrecognized key.*unknown_key/)
})

test('hidden and unavailable groups retain healthy children and references during flattening', () => {
  const parsed = parseDocument(`
categories: [{category: demo, title: Demo}]
labels: [{label: demo}]
projects:
  - github_id: owner/hidden
    group: true
    group_id: Hidden
    category: demo
    show: false
    projects: [{github_id: owner/hidden-child, labels: [demo]}]
  - name: Unavailable group
    github_id: owner/unavailable
    group: true
    group_id: Unavailable
    metadata: {github_unavailable: not_found}
    projects: [{name: Healthy child, github_id: owner/healthy-child}]
`)
  assert.equal(parsed.projects.length, 4)
  assert.equal(parsed.projects[0].show, false)
  assert.equal(parsed.projects[1].show, undefined)
  assert.equal(parsed.projects[1].group_id, 'hidden')
  assert.deepEqual(parsed.projects[1].labels, ['demo'])
  assert.equal(parsed.projects[3].group_id, 'unavailable')
  assert.equal(parsed.projects[3].show, undefined)
})

test('projects YAML allows trailing hyphens in GitHub owners', () => {
  const { projects } = parseDocument(`
projects:
  - github_id: lf-/nix-doc
  - github_id: lf-/nix-otel
`)
  assert.deepEqual(
    projects.map(({ github_id }) => github_id),
    ['lf-/nix-doc', 'lf-/nix-otel']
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
    'projects: [{github_id: owner/repo, star_count: -1}]',
    'projects: [{github_id: owner/repo, star_count: "10"}]',
    'projects: [{github_id: owner/repo, show: 1}]',
    'projects: [{github_id: owner/repo, labels: python}]',
    'projects: [{github_id: owner/repo, created_at: 2026-02-30}]',
    'projects: [{github_id: owner/repo, updated_at: yesterday}]',
    'projects: [{name: demo, github_id: https://github.com/a/b}]',
    'projects: [{name: demo, gitlab_id: owner/demo}]',
    'projects: [{github_id: -owner/demo}]',
    'projects: [{github_id: owner--/demo}]',
    'projects: [{name: demo, github_id: a/b/c}]',
    'projects: [{name: demo, github_id: a/..}]',
    'projects: [{github_id: owner/repo, updated_github_id: a/b/c}]'
  ])
    assert.throws(() => parseDocument(text), text)
})

test('schemas validate recursive records and typed metadata while preserving custom fields', () => {
  const project = projectSchema.parse({
    name: 'Group',
    github_id: 'owner/group',
    group: true,
    group_id: 'MyGroup',
    projects: [
      {
        name: 'Child',
        github_id: 'owner/child',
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
      projectSchema.safeParse({ github_id: 'owner/demo', metadata }).success,
      false
    )
  assert.equal(
    projectSchema.safeParse({
      github_id: 'owner/demo',
      projects: [{ github_id: 'owner/child', star_count: -1 }]
    }).success,
    false
  )
  assert.equal(
    projectSchema.safeParse({ github_id: 'owner/demo', custom_count: -1 })
      .success,
    false
  )
  assert.equal(
    projectSchema.safeParse({ github_id: 'owner/demo', custom_at: 'yesterday' })
      .success,
    false
  )
})

test('history can reuse project fields without imposing YAML timestamp syntax', () => {
  const pandasDate = '2026-12-03 12:34:56+00:00'
  assert.equal(yamlDateSchema.safeParse(pandasDate).success, false)
  const historyFields = historyRecordSchema
  const parsed = historyFields.parse({
    name: 'demo',
    github_id: 'owner/demo',
    created_at: pandasDate,
    custom_csv_column: 'preserved'
  })
  assert.equal(parsed.created_at, pandasDate)
  assert.ok(!Object.hasOwn(parsed, 'custom_csv_column'))
  assert.equal(
    historyFields.safeParse({ github_id: 'owner/demo', star_count: -1 })
      .success,
    false
  )
})

test('reject unknown project fields at every nesting level', () => {
  for (const key of ['star_cout', 'extra', 'update_at']) {
    assert.throws(
      () => parseDocument(`projects: [{github_id: owner/demo, ${key}: old}]`),
      /Unrecognized key/
    )
    assert.throws(
      () =>
        parseDocument(
          `projects: [{github_id: owner/group, projects: [{github_id: owner/child, ${key}: old}]}]`
        ),
      /Unrecognized key/
    )
  }
})

test('reject manual package IDs in root and nested YAML while retaining internal IDs', () => {
  for (const field of ['npm_id', 'pypi_id']) {
    for (const project of [
      `{github_id: owner/demo, ${field}: package}`,
      `{github_id: owner/group, group: true, group_id: group, projects: [{github_id: owner/demo, ${field}: package}]}`
    ]) {
      assert.throws(
        () => parseDocument(`projects: [${project}]`),
        new RegExp(`Unrecognized key.*${field}`)
      )
    }
  }
  const fields = {
    github_id: 'owner/demo',
    npm_id: '@scope/pkg',
    pypi_id: 'Foo__BAR'
  }
  assert.deepEqual(projectFieldsSchema.parse(fields), fields)
  assert.equal(
    projectSchema.parse({
      github_id: 'owner/demo'
    }).github_id,
    'owner/demo'
  )
  const manualMetrics = {
    github_id: 'owner/demo',
    npm_url: 'https://example.com/npm',
    pypi_url: 'https://example.com/pypi',
    npm_monthly_downloads: 15,
    pypi_monthly_downloads: 20
  }
  assert.deepEqual(
    parseDocument(JSON.stringify({ projects: [manualMetrics] })).projects[0],
    {
      ...manualMetrics,
      name: 'owner/demo',
      category: 'others'
    }
  )
})

test('reject GitHub-owned project fields in YAML', () => {
  for (const [field, value] of [
    ['homepage', 'https://example.com'],
    ['license', 'MIT'],
    ['license_url', 'https://example.com/LICENSE']
  ]) {
    assert.throws(
      () =>
        parseDocument(
          `projects: [{github_id: owner/demo, ${field}: ${value}}]`
        ),
      new RegExp(`Unrecognized key.*${field}`)
    )
    assert.throws(
      () =>
        parseDocument(
          `projects: [{github_id: owner/group, projects: [{github_id: owner/demo, ${field}: ${value}}]}]`
        ),
      new RegExp(`Unrecognized key.*${field}`)
    )
  }
})

test('preserve custom metadata without changing show/resource', () => {
  const parsed = parseDocument(`
projects:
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
    'projects: [{github_id: owner/a, group: true}]',
    'projects: [{github_id: owner/a, group_id: missing}]',
    'projects: [{github_id: owner/a, group: true, group_id: g}, {github_id: owner/b, group: true, group_id: g}]',
    'categories: [{category: a, title: A}, {category: a, title: B}]\nprojects: []',
    'labels: [{label: a}, {label: a}]\nprojects: []',
    'projects: [{github_id: owner/a, category: missing}]',
    'projects: [{github_id: owner/a, labels: [missing]}]'
  ])
    assert.throws(() => parseDocument(text), text)
  assert.equal(
    parseDocument(
      'projects: [{github_id: owner/group, group: true, group_id: g}, {github_id: owner/child, group_id: g}]'
    ).projects.length,
    2
  )
})

test('GitHub IDs are required and unique; names are only display labels', () => {
  const { projects } = parseDocument(`
projects:
  - github_id: Owner/Repo
  - github_id: owner/another
    name: Owner/Repo
`)
  assert.deepEqual(
    projects.map(({ github_id, name }) => [github_id, name]),
    [
      ['Owner/Repo', 'Owner/Repo'],
      ['owner/another', 'Owner/Repo']
    ]
  )
  for (const entry of ['{name: Only a name}', '{npm_id: only-a-package}'])
    assert.throws(() => parseDocument(`projects: [${entry}]`), /github_id/)
  assert.throws(
    () =>
      parseDocument(`
projects:
  - github_id: Owner/Repo
    name: Parent
    group: true
    group_id: parent
    projects: [{github_id: owner/repo, name: Different}]
`),
    /Duplicate GitHub ID: owner\/repo/
  )
})

test('YAML trims project names and descriptions and treats blank or null values as unset', () => {
  for (const value of [undefined, null, '', ' \t\n ', '  Keep  this text  ']) {
    const text = JSON.stringify({
      projects: [
        {
          github_id: 'Owner/Group',
          group: true,
          group_id: 'group',
          name: value,
          description: value,
          projects: [
            { github_id: 'Owner/Child', name: value, description: value }
          ]
        }
      ]
    })
    const { projects } = parseDocument(text)
    for (const project of projects) {
      const expected = value?.trim() || undefined
      assert.equal(project.name, expected ?? project.github_id)
      assert.equal(project.description, expected)
    }
  }
  for (const field of ['name', 'description'])
    for (const value of [1, false, [], {}])
      assert.throws(() =>
        parseDocument(
          JSON.stringify({
            projects: [{ github_id: 'owner/demo', [field]: value }]
          })
        )
      )
  for (const field of ['category', 'group_id', 'license_note'])
    assert.throws(() =>
      parseDocument(`projects: [{github_id: owner/demo, ${field}: null}]`)
    )
})

test('YAML trims shared nonempty strings before validating and matching references', () => {
  const { configuration, projects, labels, categories } = parseDocument(`
configuration: {output_file: "  output.md  ", allowed_licenses: ["  MIT  "]}
projects:
  - github_id: "  Owner/Demo  "
    created_at: "  2026-12-03  "
    category: "  tools  "
    labels: ["  demo  "]
labels: [{label: "  demo  ", description: "  Label  details  "}]
categories: [{category: "  tools  ", title: "  Tools  ", subtitle: "  Category  details  "}]
`)

  assert.equal(configuration.output_file, 'output.md')
  assert.deepEqual(configuration.allowed_licenses, ['MIT'])
  assert.equal(projects[0].github_id, 'Owner/Demo')
  assert.equal(projects[0].created_at, '2026-12-03')
  assert.equal(projects[0].category, 'tools')
  assert.deepEqual(projects[0].labels, ['demo'])
  assert.equal(labels[0].label, 'demo')
  assert.equal(labels[0].description, 'Label  details')
  assert.equal(categories[0].category, 'tools')
  assert.equal(categories[0].title, 'Tools')
  assert.equal(categories[0].subtitle, 'Category  details')
})

test('schema errors list every issue with its path', () => {
  assert.throws(
    () =>
      parseDocument(
        'configuration: {unknown_option: true}\nprojects: [{github_id: a/b, extra: x}]'
      ),
    (error: Error) =>
      error.message.startsWith('Invalid projects file (2 issues):') &&
      error.message.includes('→ at configuration') &&
      error.message.includes('→ at projects[0]')
  )
})
