import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpClient } from '../src/shared/http.ts'
import { discoverNpm } from '../src/providers/npm.ts'
import { discoverPypi } from '../src/providers/pypi.ts'

for (const [label, discover, manifests, response, expected, url] of [
  [
    'npm',
    discoverNpm,
    ['{"name":"@scope/pkg"}'],
    { name: '@scope/pkg' },
    '@scope/pkg',
    'https://registry.npmjs.org/%40scope%2Fpkg'
  ],
  [
    'PyPI',
    discoverPypi,
    [
      '[project]\nname = "Foo__bar.BAZ"',
      '[tool.poetry]\nname = "Foo__bar.BAZ"',
      '[project]\nname = "Foo__bar.BAZ"\n[tool.poetry]\nname = "ignored"'
    ],
    { info: { name: 'foo-bar-baz' } },
    'foo-bar-baz',
    'https://pypi.org/pypi/Foo__bar.BAZ/json'
  ]
] as const) {
  test(`${label} parses root names and returns matching canonical registry identity`, async () => {
    for (const manifest of manifests) {
      const http = new HttpClient({
        fetch: async (input) => {
          assert.equal(String(input), url)
          return Response.json(response)
        }
      })
      assert.equal(await discover(manifest, http), expected)
    }
  })
  test(`${label} verification 404 or unrelated identity never assigns a candidate`, async () => {
    for (const body of [
      undefined,
      label === 'npm' ? { name: 'unrelated' } : { info: { name: 'unrelated' } }
    ]) {
      const warnings: string[] = []
      const http = new HttpClient({
        warn: (message) => warnings.push(message),
        fetch: async () =>
          body ? Response.json(body) : new Response(null, { status: 404 })
      })
      assert.equal(await discover(manifests[0], http), undefined)
      assert.equal(warnings.length, body ? 0 : 1)
    }
  })
  test(`${label} operational and invalid verification responses stay fatal without leaking contents`, async () => {
    for (const response of [
      () => new Response(null, { status: 503 }),
      () =>
        Response.json({
          secret: 'raw-manifest',
          name: 'invalid/name',
          info: { name: 'invalid/name' }
        }),
      () =>
        new Response('private-token raw-manifest', {
          headers: { 'content-type': 'application/json' }
        })
    ]) {
      await assert.rejects(
        discover(
          manifests[0],
          new HttpClient({ retries: 0, fetch: async () => response() })
        ),
        (error) => {
          assert.match(
            String(error),
            /Metadata HTTP|Invalid registry|Invalid metadata JSON/
          )
          assert.doesNotMatch(
            String(error),
            /private-token|raw-manifest|invalid\/name/
          )
          return true
        }
      )
    }
  })
}

test('whitespace in candidate or canonical names is rejected, not trimmed', async () => {
  for (const name of [
    'package\n',
    'package\r',
    'package\r\n',
    ' package',
    'package '
  ]) {
    for (const [discover, manifest, body] of [
      [discoverNpm, JSON.stringify({ name }), { name }],
      [
        discoverPypi,
        `[project]\nname = ${JSON.stringify(name)}`,
        { info: { name } }
      ]
    ] as const) {
      assert.equal(
        await discover(
          manifest,
          new HttpClient({
            fetch: async () => {
              assert.fail('Invalid name became a network candidate')
            }
          })
        ),
        undefined
      )
      const validManifest =
        discover === discoverNpm
          ? '{"name":"package"}'
          : '[project]\nname = "package"'
      await assert.rejects(
        discover(
          validManifest,
          new HttpClient({
            fetch: async () => Response.json(body)
          })
        ),
        /Invalid registry/
      )
    }
  }
})

test('invalid, private, missing-name and malformed manifests never reach a registry', async () => {
  const http = new HttpClient({
    fetch: async () => {
      assert.fail('Unexpected registry request')
    }
  })
  for (const text of [
    undefined,
    '',
    '{}',
    'null',
    '[]',
    '{',
    '{"name":42}',
    '{"name":"../evil"}',
    '{"name":"pkg","private":true}',
    '{"name":"https://evil.org"}'
  ])
    assert.equal(await discoverNpm(text, http), undefined)
  for (const text of [
    undefined,
    '',
    '[project]',
    '[project',
    'name = "not-a-project-name"',
    '[project]\nname = 42',
    '[project]\nname = "-invalid"',
    '[project]\nname = "invalid/"',
    '[project]\nname = "a"\nname = "b"',
    '[project]\nname = "invalid/"\n[tool.poetry]\nname = "valid"'
  ])
    assert.equal(await discoverPypi(text, http), undefined)
})
