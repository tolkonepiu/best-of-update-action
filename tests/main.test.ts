import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { errorDebug } from '../src/main.ts'

test('debug follows bounded cycle-safe causes without messages or SDK bodies', () => {
  const native = Object.assign(new TypeError('secret DNS details'), {
    code: 'ENOTFOUND'
  })
  const origin = native.stack!.match(/file:\/\/[^)]+:\d+:\d+/)![0]
  const parser = new SyntaxError(
    'Unexpected token: PRIVATE RESPONSE BODY\n    at /PRIVATE_BODY:1:2',
    {
      cause: native
    }
  )
  const root = Object.assign(new Error('concise failure', { cause: parser }), {
    request: { headers: { authorization: 'secret' } },
    response: { body: 'secret' }
  })
  const tls = Object.assign(new Error('PRIVATE TLS RESPONSE'), {
    code: 'CERT_HAS_EXPIRED',
    cause: root
  })
  native.cause = tls
  const debug = errorDebug(root)
  assert.match(debug, /Caused by: SyntaxError/)
  assert.match(debug, /Caused by: TypeError \(ENOTFOUND\)/)
  assert.match(debug, /Caused by: Error \(CERT_HAS_EXPIRED\)/)
  assert.match(debug, /at file:\/\/.*main.test.ts:\d+:\d+/)
  assert.ok(debug.includes(origin), 'original cause callsite is retained')
  assert.doesNotMatch(
    debug,
    /secret|PRIVATE|RESPONSE|authorization|concise failure/
  )
  assert.equal(debug.match(/(?:Error|Caused by):/g)?.length, 4)
  let chain = new Error('tail')
  for (let index = 0; index < 10; index++)
    chain = new Error('body', { cause: chain })
  assert.equal(errorDebug(chain).match(/(?:Error|Caused by):/g)?.length, 5)
})

test('debug uses the code-owned error class, not an SDK-overridden name', () => {
  class TransportFailure extends Error {}
  const error = new TransportFailure('PRIVATE BODY')
  error.name = 'PRIVATE SDK RESPONSE'
  assert.match(errorDebug(error), /^Error: TransportFailure/)
  assert.doesNotMatch(errorDebug(error), /PRIVATE/)
})

test('main masks nonempty token before failure logs and omits empty masks', () => {
  for (const token of ['fake-test-token', '']) {
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import { main } from './src/main.ts'; await main()"
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: {
          ...process.env,
          INPUT_GITHUB_KEY: token,
          INPUT_PROJECTS_FILE: 'missing-input.yaml',
          GITHUB_WORKSPACE: process.cwd()
        }
      }
    )
    assert.equal(child.status, 1, child.stderr)
    assert.match(child.stdout, /::error::/)
    assert.match(child.stdout, /::debug::Error: Error \(ENOENT\)/)
    if (token) {
      const mask = child.stdout.indexOf(`::add-mask::${token}`)
      assert.ok(mask >= 0 && mask < child.stdout.indexOf('::error::'))
    } else assert.doesNotMatch(child.stdout, /::add-mask::/)
  }
})
