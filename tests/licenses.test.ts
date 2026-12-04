import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isPermissiveLicense,
  licenseAllowed,
  licensePresentation,
  normalizeLicense
} from '../src/licenses.ts'
import { licenseInfoSchema } from '../src/schemas/project.ts'
import { html } from '../src/escape.ts'
import type { Project } from '../src/model.ts'

function renderLicense(project: Project): string {
  const { label, url, suffix } = licensePresentation(project)
  return (url ? `[${html(label)}](<${url}>)` : html(label)) + html(suffix)
}

test('normalize SPDX without silently changing version ambiguity', () => {
  for (const license of [
    'MIT',
    'GPL-3.0',
    'GPL-2.0+',
    'MIT OR Apache-2.0',
    'GPL-2.0-only WITH Classpath-exception-2.0'
  ]) {
    const info = normalizeLicense(license)
    assert.ok(info.status === 'spdx')
    assert.equal(info.expression, license)
  }
  assert.deepEqual(normalizeLicense('mit'), {
    status: 'spdx',
    expression: 'MIT',
    raw: 'mit'
  })
  assert.deepEqual(normalizeLicense('gpl-3.0'), {
    status: 'spdx',
    expression: 'GPL-3.0',
    raw: 'gpl-3.0'
  })
  assert.equal(normalizeLicense('MIT AND garbage').status, 'unknown')
  assert.equal(normalizeLicense('LicenseRef-component').status, 'spdx')
})

test('license state schemas reject impossible combinations', () => {
  for (const info of [
    { status: 'spdx', raw: 'MIT' },
    { status: 'spdx', expression: 'MIT' },
    { status: 'custom', raw: 'custom' },
    { status: 'unknown', url: 'https://example.com/license' },
    { status: 'none', expression: 'MIT' },
    {
      status: 'custom',
      raw: 'custom',
      url: 'https://example.com/license',
      expression: 'MIT'
    }
  ])
    assert.equal(licenseInfoSchema.safeParse(info).success, false)
  for (const value of [
    'MIT',
    'NOASSERTION',
    undefined,
    'https://example.com/license'
  ]) {
    assert.equal(
      licenseInfoSchema.safeParse(normalizeLicense(value)).success,
      true
    )
  }
})

test('vague license families remain unknown without inferred versions or rights', () => {
  const url = 'https://example.com/LICENSE'
  for (const raw of [
    'GPL',
    'LGPL',
    'AGPL',
    'BSD',
    'Apache',
    'GNU',
    'GNU GPL',
    'GNU General Public License',
    'gpl',
    'bsd',
    'apache',
    'Apache License',
    'GPLv3',
    'MIT License'
  ]) {
    assert.deepEqual(normalizeLicense(raw, url), {
      status: 'unknown',
      raw,
      url
    })
    assert.equal(isPermissiveLicense(raw), false)
    assert.equal(
      licenseAllowed(raw, [
        'MIT',
        'Apache-2.0',
        'BSD-2-Clause',
        'GPL-3.0-or-later'
      ]),
      false
    )
    const rendered = licensePresentation({
      name: 'unclear',
      github_id: 'example/unclear',
      license: raw,
      license_url: url
    })
    assert.equal(rendered.label, 'Unknown')
    assert.equal(rendered.url, 'https://example.com/LICENSE')
  }
})

test('AND requires all terms, OR either, WITH explicit exception approval', () => {
  assert.equal(licenseAllowed('MIT AND Apache-2.0', ['MIT']), false)
  assert.equal(
    licenseAllowed('MIT AND Apache-2.0', ['MIT', 'Apache-2.0']),
    true
  )
  assert.equal(licenseAllowed('MIT OR Apache-2.0', ['MIT']), true)
  assert.equal(licenseAllowed('(MIT AND Apache-2.0) OR ISC', ['ISC']), true)
  assert.equal(
    licenseAllowed('GPL-2.0-only WITH Classpath-exception-2.0', [
      'GPL-2.0-only'
    ]),
    false
  )
  assert.equal(
    licenseAllowed('GPL-2.0-only WITH Classpath-exception-2.0', [
      'GPL-2.0-only WITH Classpath-exception-2.0'
    ]),
    true
  )
  assert.equal(licenseAllowed('NOASSERTION', []), false)
  assert.equal(licenseAllowed(undefined, []), false)
  assert.equal(licenseAllowed(undefined, ['all']), true)
  assert.equal(
    licenseAllowed('https://example.com/terms', ['https://example.com/terms']),
    true
  )
})

test('link the entire SPDX expression only to component evidence', () => {
  const rendered = renderLicense({
    name: 'components',
    github_id: 'example/components',
    license: 'MIT AND Apache-2.0',
    license_url: 'https://example.com/LICENSE',
    license_scope: 'root component only',
    license_note: 'Check bundled components'
  })
  assert.equal(
    rendered,
    '[(MIT AND Apache-2.0)](<https://example.com/LICENSE>) — scope: root component only — Check bundled components'
  )
  for (const [license, label] of [
    ['mit', 'MIT'],
    ['LicenseRef-component', 'LicenseRef-component'],
    ['MIT OR Apache-2.0', '(MIT OR Apache-2.0)'],
    [
      'GPL-2.0-only WITH Classpath-exception-2.0',
      'GPL-2.0-only WITH Classpath-exception-2.0'
    ]
  ]) {
    assert.equal(
      renderLicense({ github_id: 'example/plain', name: 'plain', license }),
      label
    )
    assert.equal(
      renderLicense({
        name: 'linked',
        github_id: 'example/linked',
        license,
        license_url: 'https://example.com/COPYING'
      }),
      `[${label}](<https://example.com/COPYING>)`
    )
  }
})

test('compact labels keep absent, unknown and custom licenses distinct', () => {
  assert.equal(normalizeLicense().status, 'none')
  assert.equal(normalizeLicense('NOASSERTION').status, 'unknown')
  const unclear = renderLicense({
    name: 'demo',
    github_id: 'example/demo',
    license: 'NOASSERTION',
    license_url: 'https://example.com/license'
  })
  assert.equal(unclear, '[Unknown](<https://example.com/license>)')
  assert.equal(
    renderLicense({ github_id: 'example/demo', name: 'demo' }),
    'Unlicensed'
  )
  assert.equal(
    renderLicense({
      github_id: 'example/demo',
      name: 'demo',
      license: 'https://example.com/custom'
    }),
    '[Custom](<https://example.com/custom>)'
  )
  assert.equal(
    renderLicense({
      name: 'demo',
      github_id: 'example/demo',
      license: 'https://example.com/custom',
      license_url: 'https://example.com/COPYING'
    }),
    '[Custom](<https://example.com/COPYING>)'
  )
  assert.equal(
    renderLicense({
      name: 'demo',
      github_id: 'example/demo',
      license_url: 'https://example.com/COPYING'
    }),
    '[Unlicensed](<https://example.com/COPYING>)'
  )
  assert.doesNotMatch(
    renderLicense({
      name: 'demo',
      github_id: 'example/demo',
      license: 'NOASSERTION',
      license_url: 'javascript:alert(1)',
      license_note: '<script>bad</script>'
    }),
    /javascript:|<script>/
  )
})

test('ranking bonus preserves legacy non-warning licenses', () => {
  for (const license of [
    'MIT',
    'Apache-2.0',
    'ISC',
    'BSD-3-Clause',
    'MPL-2.0',
    'BSD-2-Clause',
    'Unlicense',
    'EPL-2.0',
    'CC-BY-SA-4.0',
    'PSF-2.0'
  ])
    assert.equal(isPermissiveLicense(license), true)
  for (const license of [
    'GPL-3.0',
    'GPL-2.0',
    'LGPL-3.0',
    'AGPL-3.0',
    'CC0-1.0'
  ])
    assert.equal(isPermissiveLicense(license), false)
  assert.equal(isPermissiveLicense('MIT AND GPL-3.0'), false)
})

test('HTTP license URLs use the same safety rules regardless of host', () => {
  for (const url of [
    'https://example.com/LICENSE',
    'https://bit.ly/MIT',
    'http://git.io/license',
    'https://BIT.LY./terms',
    'https://www.git.io/terms'
  ]) {
    const normalized = new URL(url).href
    assert.equal(normalizeLicense(url).status, 'custom')
    assert.equal(normalizeLicense(url).url, normalized)
    assert.equal(normalizeLicense('MIT', url).url, normalized)
    for (const project of [
      { github_id: 'example/custom', name: 'custom', license: url },
      {
        github_id: 'example/known',
        name: 'known',
        license: 'MIT',
        license_url: url
      },
      {
        github_id: 'example/unknown',
        name: 'unknown',
        license: 'NOASSERTION',
        license_url: url
      },
      { github_id: 'example/absent', name: 'absent', license_url: url }
    ])
      assert.ok(renderLicense(project).includes(`](<${normalized}>)`))
  }
  for (const url of [
    'javascript:alert(1)',
    'file:///license',
    'https://user:secret@example.com/LICENSE',
    'https://user@example.com/LICENSE',
    'https://:secret@example.com/LICENSE',
    'not a URL'
  ]) {
    assert.equal(normalizeLicense(url).status, 'unknown')
    assert.equal(normalizeLicense(url).url, undefined)
    assert.equal(normalizeLicense('MIT', url).url, undefined)
    assert.equal(
      renderLicense({
        github_id: 'example/unsafe',
        name: 'unsafe',
        license: 'MIT',
        license_url: url
      }),
      'MIT'
    )
    assert.equal(
      renderLicense({
        github_id: 'example/unsafe',
        name: 'unsafe',
        license: url
      }),
      'Unknown'
    )
  }
})
