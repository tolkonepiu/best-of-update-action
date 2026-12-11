import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/document/configuration.ts'
import { parseDocument } from '../src/document/parse.ts'
import { getChanges } from '../src/history/changes.ts'
import {
  groupProjects,
  prepareProjects,
  visibleProjects
} from '../src/ranking/projects.ts'
import {
  renderChanges,
  renderList as renderGroupedList
} from '../src/render/markdown.ts'
import { providers } from '../src/providers/index.ts'
import type { Project, ProjectDocument } from '../src/model.ts'

const now = new Date('2026-12-03T00:00:00Z')
function renderList(
  doc: ProjectDocument,
  projects: Project[],
  options: Parameters<typeof renderGroupedList>[2] = {}
): string {
  return renderGroupedList(doc, groupProjects(projects), options)
}
function document(projects: Project[] = []): ProjectDocument {
  return {
    projects,
    categories: [
      { category: 'tools', title: 'Tools' },
      { category: 'empty', title: 'Empty' }
    ],
    labels: [
      {
        label: 'safe',
        name: 'Safe',
        description: 'Safe tools',
        url: 'https://example.org/label',
        image: 'https://example.org/icon.svg'
      }
    ],
    configuration: {
      ...defaultConfig,
      min_projectrank: 0,
      min_stars: 0,
      min_description_length: 0,
      require_license: false,
      allowed_licenses: [],
      project_dead_months: 0,
      ascii_description: false
    }
  }
}

test('empty display names use the GitHub ID in the list and changes', () => {
  const doc = document()
  for (const name of [undefined, '', ' \t ']) {
    const project = { github_id: 'owner/repo', name }
    const expected = '<a href="https://github.com/owner/repo">owner/repo</a>'
    assert.ok(renderList(doc, [project], { now }).includes(expected))
    assert.ok(
      renderChanges({ up: [], down: [], added: [project] }, doc, now).includes(
        expected
      )
    )
  }
})

test('renamed repositories use the current GitHub name and URL without replacing custom names', () => {
  const repo = {
    github_id: 'old/repo',
    updated_github_id: 'NewOwner/NewRepo',
    github_url: 'https://github.com/old/repo',
    homepage: 'https://example.org/project'
  }
  const canonicalUrl = 'https://github.com/NewOwner/NewRepo'
  for (const name of [undefined, repo.github_id, 'Custom name']) {
    const doc = parseDocument(
      JSON.stringify({ projects: [{ github_id: repo.github_id, name }] })
    )
    const project = { ...doc.projects[0], ...repo }
    for (const useHomepage of [false, true]) {
      doc.configuration.use_homepage = useHomepage
      const href = useHomepage ? repo.homepage : canonicalUrl
      const label = name ?? repo.updated_github_id
      const expected = `<a href="${href}">${label}</a>`
      const list = renderList(doc, [project], { now })
      const changes = renderChanges(
        { up: [], down: [], added: [project] },
        doc,
        now
      )
      assert.ok(list.includes(expected), expected)
      assert.ok(changes.includes(expected), expected)
      assert.ok(list.includes(`[GitHub](${canonicalUrl})`))
      assert.ok(!list.includes(repo.github_url))
    }
  }
})

test('list options: categories, TOC, legend, labels, status, description, trusted templates', () => {
  const doc = document()
  doc.configuration.category_heading = 'robust'
  doc.configuration.max_description_length = 20
  const output = renderList(
    doc,
    [
      {
        name: 'Tool',
        github_id: 'example/tool',
        homepage: 'https://example.org',
        category: 'tools',
        description: 'A useful café with a very long description',
        license: 'MIT OR Apache-2.0',
        labels: ['safe'],
        npm_id: 'tool',
        star_count: 12,
        projectrank: 20,
        projectrank_placing: 1,
        created_at: '2026-11-01'
      }
    ],
    {
      header: '# Trusted {project_count} / {category_count} / {stars_count}',
      footer: 'Footer {project_count}',
      now
    }
  )
  assert.match(output, /# Trusted 1 \/ 2 \/ 12/)
  assert.match(output, /<h2 id='tools'>Tools<\/h2>/)
  assert.match(output, /## Contents/)
  assert.match(output, /## Explanation/)
  assert.ok(output.includes('Combined project-quality score'))
  assert.ok(output.includes('Warning _(e.g. missing/risky license)_'))
  assert.match(output, /Safe tools/)
  assert.match(output, /🥇20 ·  ⭐ 12 · 🐣/)
  assert.match(output, /A useful café with a very long description/)
  assert.ok(output.includes('MIT OR Apache-2.0'))
  assert.ok(!output.includes('spdx.org/licenses/'))
  assert.ok(output.endsWith('Footer 1'))
  doc.configuration = {
    ...doc.configuration,
    generate_toc: false,
    generate_legend: false,
    hide_project_license: true,
    hide_empty_categories: true,
    category_heading: 'simple',
    ascii_description: true
  }
  const simple = renderList(
    doc,
    [
      {
        name: 'Tool',
        github_id: 'example/tool',
        category: 'tools',
        npm_id: 'tool',
        license: 'MIT',
        description: 'café'
      }
    ],
    { now }
  )
  assert.match(simple, /## Tools/)
  for (const absent of ['Contents', 'Explanation', 'spdx.org', 'Empty', 'é'])
    assert.ok(!simple.includes(absent), absent)
})

test('malicious metadata is escaped; invalid or missing href renders plain name', () => {
  const doc = document()
  doc.configuration.use_homepage = true
  const malicious = renderList(
    doc,
    [
      {
        name: '<img src=x onerror=alert(1)> [x](javascript:alert(1))',
        description: '<script>alert(1)</script>',
        category: 'tools',
        homepage: {} as unknown as string,
        github_url: 'javascript:alert(1)',
        github_id: 'bad/<script>',
        labels: ['<img>'],
        license: 'MIT'
      },
      {
        github_id: 'bad/<script>',
        name: 'No href',
        homepage: 'javascript:evil',
        category: 'tools'
      },
      {
        name: 'Credentials',
        github_id: 'example/credentials',
        homepage: 'https://user:pass@example.org/',
        category: 'tools'
      },
      { name: 'Canonical', github_id: 'owner/repo', category: 'tools' },
      {
        github_id: 'example/registry',
        name: 'Registry',
        npm_id: '@scope/pkg',
        category: 'tools'
      },
      {
        github_id: 'example/short',
        name: 'Short',
        homepage: 'https://bit.ly/abc',
        category: 'tools'
      },
      {
        name: 'Old short asset',
        github_id: 'example/old-short-asset',
        homepage: 'https://git.io/abc',
        category: 'tools'
      },
      {
        name: 'URL escaping',
        github_id: 'example/url-escaping',
        homepage: 'https://example.org/a)<script>',
        category: 'tools'
      }
    ],
    { now }
  )
  assert.ok(!malicious.includes('<script>'))
  assert.ok(!malicious.includes('<img src=x'))
  assert.ok(!malicious.includes('[object Object]'))
  assert.ok(!malicious.includes('](<javascript:'))
  assert.ok(malicious.includes('https://bit.ly/abc'))
  assert.ok(malicious.includes('https://git.io/abc'))
  assert.ok(!malicious.includes('user:pass'))
  assert.match(malicious, /<summary><b>No href<\/b>/)
  assert.ok(!malicious.includes('href="javascript:'))
  assert.match(malicious, /https:\/\/github.com\/owner\/repo/)
  assert.match(malicious, /https:\/\/www.npmjs.com\/package\/%40scope\/pkg/)
  assert.match(malicious, /%3Cscript%3E/)
})

test('homepage preference is opt-in across shared rows and changes, with provider fallback', () => {
  const doc = document()
  const projects: Project[] = [
    { name: 'Main', github_id: 'owner/repo', npm_id: 'pkg' },
    { name: 'Hidden', github_id: 'owner/hidden', show: false },
    { github_id: 'owner/resource', name: 'Resource', resource: true },
    { github_id: 'owner/homepage', name: 'Homepage only' },
    { github_id: 'owner/group', name: 'Group', group: true, group_id: 'g' },
    { github_id: 'owner/child', name: 'Child', group_id: 'g', npm_id: 'pkg' }
  ].map((project) => ({ ...project, homepage: 'https://example.org/home' }))
  const fallbacks = [
    'https://github.com/owner/repo',
    'https://github.com/owner/hidden',
    'https://github.com/owner/resource',
    'https://github.com/owner/homepage',
    'https://github.com/owner/group',
    'https://github.com/owner/child'
  ]
  for (const useHomepage of [false, true]) {
    doc.configuration.use_homepage = useHomepage
    const list = renderList(doc, projects, { now })
    const changes = renderChanges(
      { up: [], down: [], added: projects },
      doc,
      now
    )
    for (const [index, project] of projects.entries()) {
      const href = useHomepage ? project.homepage : fallbacks[index]
      const name = href
        ? `<b><a href="${href}">${project.name}</a></b>`
        : `<b>${project.name}</b>`
      assert.ok(list.includes(name), name)
      assert.equal(changes.includes(name), project.show !== false, name)
    }
    if (!useHomepage)
      for (const output of [list, changes])
        assert.ok(!output.includes('https://example.org/home'))
  }
  const invalid = [
    { name: 'Invalid', homepage: 'javascript:evil', github_id: 'owner/repo' },
    {
      github_id: 'owner/missing-homepage',
      name: 'Missing homepage',
      npm_id: 'pkg'
    }
  ]
  for (const output of [
    renderList(doc, invalid, { now }),
    renderChanges({ up: [], down: [], added: invalid }, doc, now)
  ]) {
    assert.ok(
      output.includes('<a href="https://github.com/owner/repo">Invalid</a>')
    )
    assert.ok(
      output.includes(
        '<a href="https://github.com/owner/missing-homepage">Missing homepage</a>'
      )
    )
    assert.ok(!output.includes('javascript:'))
  }
})

test('visible projects passed to list and changes exclude filtered children', () => {
  const doc = document([
    {
      name: 'Group',
      github_id: 'example/group',
      group: true,
      group_id: 'group',
      category: 'tools',
      projectrank: 100
    },
    {
      name: 'Eligible',
      github_id: 'example/eligible',
      group_id: 'GROUP',
      category: 'tools',
      star_count: 50
    },
    {
      name: 'ExcludedForever',
      github_id: 'example/excluded-forever',
      group_id: 'group',
      category: 'tools',
      star_count: 0,
      show: true
    },
    {
      github_id: 'example/explicit-hidden',
      name: 'ExplicitHidden',
      show: false,
      category: 'tools',
      star_count: 50
    }
  ])
  doc.configuration.min_stars = 10
  const normalized = parseDocument(JSON.stringify(doc))
  const eligible = normalized.projects.find(
    (project) => project.github_id === 'example/eligible'
  )!
  eligible.license = 'MIT'
  eligible.license_url = 'https://github.com/example/eligible/blob/main/LICENSE'
  const visible = visibleProjects(
    groupProjects(prepareProjects(normalized.projects, doc.configuration, now))
  )
  const list = renderGroupedList(doc, visible, {
    header: '{project_count}',
    now
  })
  const changes = renderChanges(
    getChanges(visible, [], doc.configuration),
    doc,
    now
  )
  for (const output of [list, changes]) {
    assert.ok(output.includes('Eligible'))
    for (const absent of [
      'ExcludedForever',
      'ExplicitHidden',
      'hidden projects',
      'projects are hidden'
    ])
      assert.ok(!output.includes(absent), absent)
    assert.match(
      output,
      /https:\/\/github.com\/example\/eligible\/blob\/main\/LICENSE/
    )
  }
  assert.ok(list.startsWith('1\n'))
  assert.equal(
    renderChanges({ added: [], up: [], down: [] }, doc),
    'Nothing changed from last update.'
  )
})

test('README restores ordinary hidden projects but changes and all output omit unavailable records', () => {
  const doc = document()
  const projects: Project[] = [
    {
      github_id: 'example/visible',
      name: 'Visible',
      category: 'tools',
      show: true,
      star_count: 20
    },
    {
      github_id: 'example/hidden',
      name: 'Hidden',
      category: 'tools',
      show: false,
      star_count: 10
    },
    {
      name: 'Unavailable',
      github_id: 'example/unavailable',
      category: 'tools',
      show: false,
      metadata: { github_unavailable: 'not_found' }
    },
    {
      name: 'Group',
      github_id: 'example/group',
      group: true,
      group_id: 'g',
      category: 'tools',
      show: true
    },
    {
      github_id: 'example/visible-child',
      name: 'Visible child',
      group_id: 'g',
      category: 'tools',
      show: true
    },
    {
      github_id: 'example/hidden-child',
      name: 'Hidden child',
      group_id: 'g',
      category: 'tools',
      show: false
    },
    {
      name: 'Unavailable child',
      github_id: 'example/unavailable-child',
      group_id: 'g',
      category: 'tools',
      show: false,
      metadata: { github_unavailable: 'blocked' }
    },
    {
      name: 'Unavailable group',
      github_id: 'example/unavailable-group',
      group: true,
      group_id: 'bad',
      category: 'tools',
      show: false,
      metadata: { github_unavailable: 'not_found' }
    },
    {
      github_id: 'example/healthy-orphan',
      name: 'Healthy orphan',
      group_id: 'bad',
      category: 'tools',
      show: true
    }
  ]
  const list = renderList(doc, projects, { header: '{project_count}', now })
  const changes = renderChanges({ up: [], down: [], added: projects }, doc, now)
  assert.ok(list.startsWith('5\n'))
  assert.ok(list.includes('Show 1 hidden projects...'))
  assert.ok(list.includes('>Hidden</a></b>'))
  assert.ok(list.includes("1 projects are hidden because they don't fulfill"))
  assert.ok(!list.includes('>Hidden child</a></b>'))
  assert.ok(list.includes('Healthy orphan'))
  for (const output of [list, changes]) {
    assert.ok(!output.includes('Unavailable'))
    assert.ok(output.includes('Visible child'))
    assert.ok(output.includes('Healthy orphan'))
  }
  assert.ok(!changes.includes('>Hidden</a></b>'))
  assert.ok(!changes.includes('Hidden child'))
})

test('category subtitles from folded YAML render as Markdown emphasis', () => {
  const doc = parseDocument(`
projects: []
categories:
  - category: tools
    title: Tools
    subtitle: >
      Guides & tools
      for Nix and NixOS
`)

  assert.ok(
    renderList(doc, [], { now }).includes(
      '\n_Guides &amp; tools for Nix and NixOS_\n'
    )
  )
})

test('legacy hidden and grouped README fixture and visible-only changes', () => {
  const doc = document()
  doc.configuration.use_homepage = true
  doc.categories = [
    { category: 'tools', title: 'Tools', subtitle: 'Fixture category' },
    { category: 'empty', title: 'Empty hidden category' }
  ]
  doc.configuration = {
    ...doc.configuration,
    generate_legend: false,
    hide_empty_categories: true,
    max_description_length: 1000
  }
  const project = (name: string, extra: Partial<Project> = {}): Project => ({
    name: `example/${name}`,
    category: 'tools',
    github_id: `example/${name}`,
    github_url: `https://github.com/example/${name}`,
    projectrank: 12,
    projectrank_placing: 2,
    star_count: 1234,
    description: `Description for example/${name}.`,
    created_at: '2020-01-01',
    last_commit_pushed_at: '2026-12-02',
    show: true,
    ...extra
  })
  const visible = project('visible', { trending: 1 })
  const hidden = project('hidden', { show: false, new_addition: true })
  const child = project('group-child', { show: false })
  const group = project('group', {
    group: true,
    group_id: 'example-group',
    projects: [project('group-child-visible'), child]
  })
  const onlyHidden = project('only-hidden', { category: 'empty', show: false })
  const normalized = parseDocument(
    JSON.stringify({
      ...doc,
      projects: [visible, hidden, group, onlyHidden]
    })
  )
  // From actual legacy output, with safe arrow and intentional license text.
  const expected = `## Contents

- [Tools](#tools) _3 projects_
- [Empty hidden category](#empty-hidden-category) _1 projects_

<br>

## Tools

<a href="#contents"><img align="right" width="15" height="15" src="https://raw.githubusercontent.com/primer/octicons/main/icons/arrow-up-16.svg" alt="Back to top"></a>

_Fixture category_

<details><summary><b><a href="https://github.com/example/visible">example/visible</a></b> (🥈12 ·  ⭐ 1.2K · 📈) - Description for example/visible. <code>❗Unlicensed</code></summary>

- [GitHub](https://github.com/example/visible) (⏱️ 02.12.2026)
</details>
<details><summary><b><a href="https://github.com/example/group">example/group</a></b> (🥈12 ·  ⭐ 1.2K) - Description for example/group.</summary>


---
<details><summary><b><a href="https://github.com/example/group-child-visible">example/group-child-visible</a></b> (🥈12 ·  ⭐ 1.2K) - Description for example/group-child-visible. <code>❗Unlicensed</code></summary>

- [GitHub](https://github.com/example/group-child-visible) (⏱️ 02.12.2026)
</details>

<br>

 _1 projects are hidden because they don't fulfill the minimal requirements._

---
</details>
<details><summary>Show 1 hidden projects...</summary>

- <b><a href="https://github.com/example/hidden">example/hidden</a></b> (🥈12 ·  ⭐ 1.2K · ➕) - Description for example/hidden. <code>❗Unlicensed</code>
</details>
<br>

## Empty hidden category

<a href="#contents"><img align="right" width="15" height="15" src="https://raw.githubusercontent.com/primer/octicons/main/icons/arrow-up-16.svg" alt="Back to top"></a>

<details><summary>Show 1 hidden projects...</summary>

- <b><a href="https://github.com/example/only-hidden">example/only-hidden</a></b> (🥈12 ·  ⭐ 1.2K) - Description for example/only-hidden. <code>❗Unlicensed</code>
</details>
`
  assert.equal(renderList(doc, normalized.projects, { now }), expected)
  const expectedChanges = `## 📈 Trending Up

_Projects that have a higher project-quality score compared to the last update. There might be a variety of reasons, such as increased downloads or code activity._

- <b><a href="https://github.com/example/visible">example/visible</a></b> (🥈12 ·  ⭐ 1.2K · 📈) - Description for example/visible. <code>❗Unlicensed</code>

`
  assert.equal(
    renderChanges(
      { up: [visible], down: [], added: [hidden, child] },
      doc,
      now
    ),
    expectedChanges
  )
})

test('changes status uses the supplied run date consistently', () => {
  const doc = document()
  const changes = {
    up: [],
    down: [],
    added: [
      { github_id: 'example/young', name: 'Young', created_at: '2026-11-01' }
    ]
  }
  assert.match(renderChanges(changes, doc, now), /🐣/)
  assert.ok(
    !renderChanges(changes, doc, new Date('2027-12-03T00:00:00Z')).includes(
      '🐣'
    )
  )
})

test('archived status is independent of activity and shared by list and changes', () => {
  const doc = document()
  doc.configuration.project_inactive_months = 6
  doc.configuration.project_dead_months = 12
  const archived = {
    name: 'Archived tool',
    github_id: 'owner/repo',
    category: 'tools',
    archived: true,
    last_commit_pushed_at: '2025-01-01',
    star_count: 12,
    projectrank: 20,
    projectrank_placing: 1
  }
  const projects = [
    archived,
    {
      name: 'Inactive archive',
      github_id: 'example/inactive-archive',
      category: 'tools',
      archived: true,
      last_commit_pushed_at: '2026-03-01'
    },
    {
      github_id: 'example/not-archived',
      name: 'Not archived',
      category: 'tools',
      archived: false
    },
    {
      github_id: 'example/unknown-archive-status',
      name: 'Unknown archive status',
      category: 'tools'
    }
  ]
  const list = renderList(doc, projects, { now })
  const changes = renderChanges({ up: [], down: [], added: projects }, doc, now)
  for (const output of [list, changes]) {
    assert.ok(
      output.includes(
        '<b><a href="https://github.com/owner/repo">Archived tool</a></b> (🥇20 ·  ⭐ 12 · 💀 · 🗄️)'
      )
    )
    assert.equal(output.match(/💀 · 🗄️\)/g)?.length, 1)
    assert.ok(output.includes('>Inactive archive</a></b> (💤 · 🗄️)'))
    assert.ok(!output.includes('Not archived</a></b> ('))
    assert.ok(!output.includes('Unknown archive status</a></b> ('))
  }
  assert.ok(list.includes('- 🗄️&nbsp; Archived repository'))
  doc.configuration.generate_legend = false
  const withoutLegend = renderList(doc, projects, { now })
  assert.ok(!withoutLegend.includes('Archived repository'))
  assert.ok(withoutLegend.includes('🗄️)'))
})

test('license warnings touch labels and use only supplied project links', () => {
  const doc = document()
  const output = renderList(
    doc,
    [
      { github_id: 'example/missing', name: 'Missing', category: 'tools' },
      {
        github_id: 'example/unknown',
        name: 'Unknown',
        category: 'tools',
        license: 'NOASSERTION'
      },
      {
        name: 'Risk',
        github_id: 'example/risk',
        category: 'tools',
        license: 'AGPL-3.0',
        license_url: 'https://github.com/owner/repo/blob/main/LICENSE'
      },
      {
        github_id: 'example/no-source',
        name: 'No source',
        category: 'tools',
        license: 'MIT'
      }
    ],
    { now }
  )
  assert.ok(output.includes('<code>❗Unlicensed</code>'))
  assert.ok(output.includes('<code>❗Unknown</code>'))
  assert.ok(
    output.includes(
      '<code>❗<a href="https://github.com/owner/repo/blob/main/LICENSE">AGPL-3.0</a></code>'
    )
  )
  assert.ok(output.includes('<code>MIT</code>'))
  assert.ok(!output.includes('spdx.org/licenses/'))
})

test('license HTML uses plaintext expression and suffix, never Markdown parseback', () => {
  const doc = document()
  const output = renderList(
    doc,
    [
      {
        name: 'License text',
        github_id: 'example/license-text',
        category: 'tools',
        license: 'MIT OR Apache-2.0',
        license_url: 'https://example.org/LICENSE?a=1&b=2',
        license_scope: 'root [scope] *only* <img src=x>',
        license_note: 'Check `bundles` & "terms"'
      }
    ],
    { now }
  )
  assert.ok(
    output.includes(
      '<a href="https://example.org/LICENSE?a=1&amp;b=2">(MIT OR Apache-2.0)</a> — scope: root [scope] *only* &lt;img src=x&gt; — Check `bundles` &amp; &quot;terms&quot;'
    )
  )
  assert.doesNotMatch(output, /\\\[|\\\*|&amp;lt;|<img src=x>/)
})

test('registry presentation preserves provider links and metrics without command blocks', () => {
  const doc = document()
  const output = renderList(
    doc,
    [
      {
        name: 'Packages',
        github_id: 'example/packages',
        category: 'tools',
        pypi_id: 'pkg',
        pypi_monthly_downloads: 1200,
        pypi_dependent_project_count: 7,
        npm_id: '@scope/pkg',
        npm_monthly_downloads: 3400,
        dockerhub_id: 'owner/pkg',
        dockerhub_pulls: 4500,
        dockerhub_stars: 6
      }
    ],
    { now }
  )
  for (const expected of [
    '[GitHub](https://github.com/example/packages)',
    '[PyPi](https://pypi.org/project/pkg/) (📥 1.2K / month · 📦 7)',
    '[npm](https://www.npmjs.com/package/%40scope/pkg) (📥 3.4K / month)',
    '[Docker Hub](https://hub.docker.com/r/owner/pkg) (📥 4.5K · ⭐ 6)'
  ])
    assert.ok(output.includes(expected), expected)
  assert.ok(!output.includes('```'))
})

test('injected provider definition is rendered without provider-specific code', () => {
  const doc = document()
  const registry = [
    ...providers,
    {
      label: 'Demo',
      showWhen: 'id' as const,
      view: (project: Project) => ({
        id:
          typeof project.metadata?.demo_id === 'string'
            ? project.metadata.demo_id
            : undefined,
        metrics: [{ kind: 'number' as const, icon: '📥', value: 1200 }]
      }),
      href: (id: string) =>
        `https://example.org/packages/${encodeURIComponent(id)}`
    }
  ]
  const project: Project = {
    name: 'Example',
    category: 'tools',
    github_id: 'owner/repo',
    metadata: { demo_id: 'demo-package' }
  }
  const output = renderList(doc, [project], { now, providers: registry })
  assert.ok(
    output.includes(
      '[Demo](https://example.org/packages/demo-package) (📥 1.2K)'
    )
  )
  assert.ok(output.indexOf('[GitHub]') < output.indexOf('[Demo]'))
  const noGithub = renderList(doc, [project], {
    now,
    providers: registry.filter((provider) => provider.label !== 'GitHub')
  })
  assert.ok(
    noGithub.includes(
      '<a href="https://example.org/packages/demo-package">Example</a>'
    )
  )
  const changes = renderChanges(
    { up: [], down: [], added: [project] },
    doc,
    now,
    registry.filter((provider) => provider.label !== 'GitHub')
  )
  assert.ok(
    changes.includes(
      '<a href="https://example.org/packages/demo-package">Example</a>'
    )
  )
})

test('provider metric data is escaped without changing literal parentheses', () => {
  const doc = document()
  const registry = [
    {
      label: 'Unsafe',
      showWhen: 'id' as const,
      view: () => ({
        id: 'package',
        metrics: [
          {
            kind: 'number' as const,
            icon: '<img src=x>',
            value: 1,
            suffix: ' [link](javascript:evil)\n(total)'
          },
          { kind: 'text' as const, value: '<b>[unsafe](url)</b>' },
          { kind: 'date' as const, value: '<script>\nX' }
        ]
      }),
      href: () => 'https://example.org/package'
    }
  ]
  const output = renderList(
    doc,
    [{ github_id: 'example/project', name: 'Example', category: 'tools' }],
    {
      now,
      providers: registry
    }
  )
  assert.ok(output.includes('&lt;img src=x&gt;'))
  assert.ok(output.includes('\\[link\\](javascript:evil) (total)'))
  assert.ok(output.includes('&lt;script&gt; X'))
  assert.ok(output.includes('&lt;b&gt;\\[unsafe\\](url)&lt;/b&gt;'))
  assert.ok(!output.includes('<img src=x>'))
  assert.ok(!output.includes('[link](javascript:evil)'))
})

test('GitHub contributor overflow replaces the numeric metric', () => {
  const project: Project = {
    name: 'Tool',
    github_id: 'owner/repo',
    category: 'tools',
    contributor_count: 350,
    metadata: {
      github_contributors_overflow: {
        repository_id: 'R_kgDOExample',
        checked_at: '2026-12-02T00:00:00.000Z'
      }
    }
  }
  const output = renderList(document(), [project], { now })
  assert.ok(
    output.includes('[GitHub](https://github.com/owner/repo) (👨‍💻 A lot)')
  )
  assert.ok(!output.includes('👨‍💻 350'))
})

test('changes render compact rows with license and links in all sections', () => {
  const doc = document()
  const project = {
    name: 'Tool',
    github_id: 'owner/repo',
    license: 'MIT',
    license_url: 'https://github.com/owner/repo/blob/main/LICENSE',
    npm_id: 'tool'
  }
  const result = renderChanges(
    {
      up: [{ ...project, trending: 1 }],
      down: [{ ...project, trending: -1 }],
      added: [{ ...project, new_addition: true }]
    },
    doc
  )
  for (const section of ['Trending Up', 'Trending Down', 'Added Projects'])
    assert.ok(result.includes(section))
  assert.equal(
    result.match(/github.com\/owner\/repo\/blob\/main\/LICENSE/g)?.length,
    3
  )
  assert.ok(!result.includes('<details>'))
})

test('compact counts, source metrics, dates and prepared description appear in details', () => {
  const doc = document()
  doc.configuration.max_description_length = 1000
  const output = renderList(
    doc,
    [
      {
        name: 'Tool',
        github_id: 'owner/repo',
        category: 'tools',
        star_count: 2591029,
        github_release_downloads: 1200000,
        contributor_count: 350,
        open_issue_count: 320,
        closed_issue_count: 680,
        last_commit_pushed_at: '2026-12-02',
        npm_id: 'tool',
        npm_monthly_downloads: 2600000,
        description: 'A long description '.repeat(12)
      }
    ],
    { header: '{stars_count}', now }
  )
  assert.ok(output.startsWith('2.6M\n'))
  assert.match(output, /<details><summary>/)
  assert.match(output, /⭐ 2.6M/)
  assert.match(output, /📥 1.2M · 📋 1K - 32% open · ⏱️ 02.12.2026/)
  assert.match(output, /\[npm\].*📥 2.6M \/ month/)
  assert.match(output, /description A\.\. <code>/)
})

test('matches original prepared GitHub and registry fixture with safe URL substitutions', () => {
  const doc = document()
  doc.configuration.use_homepage = true
  doc.categories = [{ category: 'tools', title: 'Tools' }]
  doc.labels = []
  doc.configuration = {
    ...doc.configuration,
    generate_legend: false,
    hide_empty_categories: true,
    max_description_length: 1000
  }
  const project: Project = {
    name: 'example/tool',
    category: 'tools',
    homepage: 'https://github.com/example/tool',
    github_id: 'example/tool',
    github_url: 'https://github.com/example/tool',
    projectrank: 24,
    projectrank_placing: 1,
    star_count: 2591029,
    description: (
      'Detailed sample description demonstrates the original description processing ' +
      'stage. It preserves complete words and adds a period when needed. '
    ).repeat(5),
    license: 'MIT',
    license_url: 'https://github.com/example/tool/blob/main/LICENSE',
    contributor_count: 350,
    fork_count: 5900,
    github_release_downloads: 1234000,
    github_dependent_project_count: 14,
    open_issue_count: 4480,
    closed_issue_count: 9520,
    created_at: '2024-01-01',
    updated_at: '2026-12-02',
    last_commit_pushed_at: '2026-12-02',
    pypi_id: 'example-package',
    pypi_url: 'https://pypi.org/project/example-package/',
    pypi_monthly_downloads: 1234000,
    npm_id: '@example/tool',
    npm_url: 'https://www.npmjs.com/package/@example/tool',
    npm_monthly_downloads: 2591029
  }
  const projects = [
    project,
    {
      ...project,
      name: 'example/short',
      github_id: 'example/short',
      description:
        'Description with <markup> and :emoji_code: that needs normalization'
    }
  ]
  // Original formatter fixture, adjusted for project license links and the safe arrow.
  const expected = `## Contents

- [Tools](#tools) _2 projects_

<br>

## Tools

<a href="#contents"><img align="right" width="15" height="15" src="https://raw.githubusercontent.com/primer/octicons/main/icons/arrow-up-16.svg" alt="Back to top"></a>

<details><summary><b><a href="https://github.com/example/tool">example/tool</a></b> (🥇24 ·  ⭐ 2.6M) - Detailed sample description demonstrates the original description processing stage. It preserves complete words and.. <code><a href="https://github.com/example/tool/blob/main/LICENSE">MIT</a></code></summary>

- [GitHub](https://github.com/example/tool) (👨‍💻 350 · 🔀 5.9K · 📥 1.2M · 📦 14 · 📋 14K - 32% open · ⏱️ 02.12.2026)
- [PyPi](https://pypi.org/project/example-package/) (📥 1.2M / month)
- [npm](https://www.npmjs.com/package/@example/tool) (📥 2.6M / month)
</details>
<details><summary><b><a href="https://github.com/example/tool">example/short</a></b> (🥇24 ·  ⭐ 2.6M) - Description with markup and that needs normalization. <code><a href="https://github.com/example/tool/blob/main/LICENSE">MIT</a></code></summary>

- [GitHub](https://github.com/example/tool) (👨‍💻 350 · 🔀 5.9K · 📥 1.2M · 📦 14 · 📋 14K - 32% open · ⏱️ 02.12.2026)
- [PyPi](https://pypi.org/project/example-package/) (📥 1.2M / month)
- [npm](https://www.npmjs.com/package/@example/tool) (📥 2.6M / month)
</details>
`
  assert.equal(renderList(doc, projects, { now }), expected)
})

test('compact count boundaries match original formatter', () => {
  const doc = document()
  doc.configuration.generate_toc = false
  doc.configuration.generate_legend = false
  doc.configuration.hide_empty_categories = true
  for (const [value, expected] of [
    [0, '0'],
    [999, '1K'],
    [1000, '1K'],
    [9999, '10K'],
    [99999, '100K'],
    [999999, '1M'],
    [1000000, '1M'],
    [2591029, '2.6M'],
    [1000000000, '1B'],
    [1000000000000, '1T']
  ] as const) {
    assert.ok(
      renderList(
        doc,
        [
          {
            github_id: 'example/count',
            name: 'Count',
            category: 'tools',
            star_count: value
          }
        ],
        {
          header: '{stars_count}',
          now
        }
      ).startsWith(`${expected}\n`),
      `${value} should render as ${expected}`
    )
  }
})

test('ASCII description processing strips unicode before final punctuation', () => {
  const doc = document()
  doc.configuration.ascii_description = true
  const output = renderList(
    doc,
    [
      {
        github_id: 'example/words',
        name: 'Words',
        category: 'tools',
        description: 'Hello 😀'
      },
      {
        github_id: 'example/emoji',
        name: 'Emoji',
        category: 'tools',
        description: '😀'
      }
    ],
    { now }
  )
  assert.ok(output.includes('>Words</a></b> - Hello.'))
  assert.ok(output.includes('>Emoji</a></b> -  <code>'))
  assert.ok(!output.includes('Hello .'))
})

test('legacy resource and provider links oracle with robust category heading', () => {
  const doc = document()
  doc.configuration.use_homepage = true
  doc.categories = [{ category: 'Tools_ID', title: 'Tools' }]
  doc.configuration = {
    ...doc.configuration,
    generate_toc: false,
    generate_legend: false,
    hide_project_license: true,
    category_heading: 'robust',
    max_description_length: 1000
  }
  const output = renderList(
    doc,
    [
      {
        name: 'Resource',
        github_id: 'example/resource',
        category: 'Tools_ID',
        homepage: 'https://example.org/',
        description: 'Example',
        resource: true
      },
      {
        name: 'Tool',
        category: 'Tools_ID',
        homepage: 'https://example.org/',
        description: 'Example',
        github_id: 'owner/repo',
        github_url: 'https://github.com/owner/repo',
        pypi_id: 'tool',
        pypi_url: 'https://pypi.org/project/tool/',
        npm_id: 'tool',
        npm_url: 'https://www.npmjs.com/package/tool',
        dockerhub_id: 'owner/tool',
        dockerhub_url: 'https://hub.docker.com/r/owner/tool'
      },
      {
        github_id: 'example/empty',
        name: 'Empty',
        category: 'Tools_ID',
        description: 'Example'
      }
    ],
    { now }
  )
  assert.ok(output.includes("<h2 id='Tools_ID'>Tools</h2>"))
  assert.ok(
    output.includes(
      '🔗&nbsp;<b><a href="https://example.org/">Resource</a></b>  - Example.\n'
    )
  )
  assert.ok(
    output.includes(`<details><summary><b><a href="https://example.org/">Tool</a></b> - Example.</summary>

- [GitHub](https://github.com/owner/repo)
- [PyPi](https://pypi.org/project/tool/)
- [npm](https://www.npmjs.com/package/tool)
- [Docker Hub](https://hub.docker.com/r/owner/tool)
</details>`)
  )
  assert.ok(
    renderList(
      doc,
      [{ github_id: 'example/empty', name: 'Empty', category: 'Tools_ID' }],
      { now, providers: [] }
    ).includes('- _No project information available._\n</details>')
  )
  doc.categories = [{ category: "bad' onclick='evil", title: 'Unsafe' }]
  const unsafe = renderList(
    doc,
    [
      {
        github_id: 'example/unsafe',
        name: 'Unsafe',
        category: "bad' onclick='evil",
        npm_id: 'tool;evil'
      }
    ],
    { now }
  )
  assert.ok(!unsafe.includes("onclick='"))
})

test('legacy dynamic description width does not count labels as a license', () => {
  const doc = document()
  doc.configuration.use_homepage = true
  doc.configuration.hide_project_license = true
  doc.configuration.max_description_length = 55
  const output = renderChanges(
    {
      up: [
        {
          name: 'Short',
          github_id: 'example/short',
          homepage: 'https://example.org/',
          description:
            'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa',
          labels: ['tag']
        }
      ],
      down: [],
      added: []
    },
    doc,
    now
  )
  assert.ok(
    output.includes(
      '- <b><a href="https://example.org/">Short</a></b> - alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar.. <code>tag</code>'
    )
  )
})

test('dynamic description width uses the actual unlicensed badge length', () => {
  const doc = document()
  doc.configuration.max_description_length = 55
  const prefix = `${'a '.repeat(39)}alpha`
  const output = renderChanges(
    {
      up: [
        {
          github_id: 'example/short',
          name: 'Short',
          description: `${prefix} finalword`
        }
      ],
      down: [],
      added: []
    },
    doc,
    now
  )
  assert.ok(output.includes(`${prefix}.. <code>❗Unlicensed</code>`))
})
