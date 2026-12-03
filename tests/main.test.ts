import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { errorDetails } from '../src/main.ts'

test('error details include stacks of a bounded cause chain', () => {
  const root = new Error('outer', {
    cause: new TypeError('inner', { cause: 'not an error' })
  })
  const details = errorDetails(root)
  assert.match(details, /^Error: outer\n\s+at /)
  assert.match(details, /Caused by: TypeError: inner\n\s+at /)
  let chain = new Error('tail')
  for (let index = 0; index < 10; index++)
    chain = new Error('body', { cause: chain })
  assert.equal(
    errorDetails(chain).match(/^(?:Caused by: )?Error:/gm)?.length,
    5
  )
  const cyclic = new Error('cycle')
  cyclic.cause = cyclic
  assert.equal(errorDetails(cyclic).split('Caused by').length, 5)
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
    assert.match(child.stdout, /::debug::Error: ENOENT/)
    if (token) {
      const mask = child.stdout.indexOf(`::add-mask::${token}`)
      assert.ok(mask >= 0 && mask < child.stdout.indexOf('::error::'))
    } else assert.doesNotMatch(child.stdout, /::add-mask::/)
  }
})
