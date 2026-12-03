import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from 'yaml'

const workflow = parse(
  readFileSync(
    new URL('../.github/workflows/release.yml', import.meta.url),
    'utf8'
  )
)
const steps = workflow.jobs.release.steps
const release = steps.find((step: { id?: string }) => step.id === 'version')
const zero = '0'.repeat(40)

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'best-of-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const remote = join(root, 'remote.git')
  const source = join(root, 'source')
  const checkout = join(root, 'checkout')
  const output = join(root, 'output')
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Release test',
    GIT_AUTHOR_EMAIL: 'release@example.invalid',
    GIT_COMMITTER_NAME: 'Release test',
    GIT_COMMITTER_EMAIL: 'release@example.invalid'
  }
  function git(cwd: string, ...args: string[]) {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  git(root, 'init', '--bare', '--initial-branch=main', remote)
  git(root, 'init', '--initial-branch=main', source)
  git(source, 'remote', 'add', 'origin', `file://${remote}`)
  function commit(version?: string) {
    if (version !== undefined) {
      writeFileSync(join(source, 'package.json'), JSON.stringify({ version }))
    }
    git(source, 'commit', '--allow-empty', '-am', 'Test commit')
    return git(source, 'rev-parse', 'HEAD')
  }
  function packageCommit(version: string) {
    writeFileSync(join(source, 'package.json'), JSON.stringify({ version }))
    git(source, 'add', 'package.json')
    return commit()
  }
  function run(before: string, sha: string) {
    git(source, 'push', 'origin', 'main')
    git(root, 'clone', '--no-tags', '--depth=1', `file://${remote}`, checkout)
    if (git(checkout, 'rev-parse', 'HEAD') !== sha) {
      git(checkout, 'fetch', '--no-tags', '--depth=1', 'origin', sha)
      git(checkout, 'checkout', '--detach', sha)
    }
    writeFileSync(output, '')
    const result = spawnSync('bash', ['-c', release.run], {
      cwd: checkout,
      env: { ...env, BEFORE: before, GITHUB_SHA: sha, GITHUB_OUTPUT: output },
      encoding: 'utf8'
    })
    return {
      ...result,
      output: readFileSync(output, 'utf8'),
      tags: git(checkout, 'tag').split('\n').filter(Boolean)
    }
  }
  return { git, remote, source, checkout, commit, packageCommit, run }
}

test('Renovate uses the reference presets, npm version bumps and no custom managers', () => {
  const config = parse(
    readFileSync(new URL('../.github/renovate.json5', import.meta.url), 'utf8')
  )
  assert.deepEqual(config, {
    $schema: 'https://docs.renovatebot.com/renovate-schema.json',
    extends: ['config:best-practices', ':pinVersions'],
    dependencyDashboard: false,
    packageRules: [
      { matchManagers: ['npm'], bumpVersion: 'patch' },
      {
        matchUpdateTypes: [
          'minor',
          'patch',
          'pin',
          'digest',
          'lockFileMaintenance'
        ],
        automerge: true
      }
    ]
  })
})

test('workflow isolates the event checkout and gates aliases in the same serialized job', () => {
  assert.deepEqual(workflow.on, {
    push: { branches: ['main'], paths: ['package.json'] }
  })
  assert.deepEqual(workflow.permissions, { contents: 'write' })
  assert.deepEqual(workflow.concurrency, {
    group: 'release-tags',
    'cancel-in-progress': false
  })
  assert.match(steps[0].uses, /^actions\/checkout@/)
  assert.deepEqual(steps[0].with, {
    ref: '${{ github.sha }}',
    'fetch-depth': 1,
    'fetch-tags': false
  })
  assert.match(steps[1].uses, /^actions\/setup-node@/)
  assert.equal(steps[1].with['node-version-file'], '.node-version')
  assert.deepEqual(release.env, { BEFORE: '${{ github.event.before }}' })
  assert.deepEqual(steps.at(-1), {
    name: 'Update major and minor tags',
    if: "steps.version.outputs.aliases == 'true'",
    uses: 'vweevers/additional-tags-action@v2'
  })
})

test('unchanged versions do not create or publish tags', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.0.0')
  const sha = f.commit()
  const result = f.run(before, sha)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.tags, [])
  assert.equal(result.output, '')
  assert.equal(f.git(f.source, 'ls-remote', '--tags', 'origin'), '')
})

test('multi-commit push compares before, publishes only its exact tag and permits aliases', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.9.9')
  f.git(f.source, 'tag', 'v1.9.9')
  f.git(f.source, 'tag', 'v9.99.99')
  f.git(f.source, 'push', 'origin', '--tags')
  f.commit('1.10.0')
  const sha = f.commit()
  const result = f.run(before, sha)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.tags, ['v1.10.0'])
  assert.equal(result.output, 'aliases=true\n')
  assert.equal(f.git(f.checkout, 'rev-parse', 'HEAD'), sha)
  assert.equal(
    f.git(f.source, 'ls-remote', 'origin', 'refs/tags/v1.10.0'),
    `${sha}\trefs/tags/v1.10.0`
  )
})

for (const initial of ['zero before', 'missing previous package']) {
  test(`initial release handles ${initial}`, (t) => {
    const f = fixture(t)
    const before = initial === 'zero before' ? zero : f.commit()
    const sha = f.packageCommit('1.0.0')
    const result = f.run(before, sha)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.tags, ['v1.0.0'])
    assert.equal(result.output, 'aliases=true\n')
  })
}

test('rerunning an existing exact tag at the same commit permits alias repair', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.0.0')
  const sha = f.commit('1.1.0')
  f.git(f.source, 'tag', '-a', 'v1.1.0', '-m', 'Existing release')
  f.git(f.source, 'push', 'origin', '--tags')
  const result = f.run(before, sha)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.tags, ['v1.1.0'])
  assert.equal(result.output, 'aliases=true\n')
})

test('conflicting exact tags fail without moving the remote tag', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.0.0')
  f.git(f.source, 'tag', 'v1.1.0')
  f.git(f.source, 'push', 'origin', '--tags')
  const result = f.run(before, f.commit('1.1.0'))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /already points to another commit/)
  assert.equal(result.output, '')
  assert.equal(
    f.git(f.source, 'ls-remote', 'origin', 'refs/tags/v1.1.0'),
    `${before}\trefs/tags/v1.1.0`
  )
})

test('historical runs tag their event commit but cannot roll back current-version aliases', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.0.0')
  const sha = f.commit('1.1.0')
  f.commit('1.2.0')
  const result = f.run(before, sha)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.tags, ['v1.1.0'])
  assert.equal(f.git(f.checkout, 'rev-parse', 'HEAD'), sha)
  assert.equal(result.output, '')
})

test('later documentation-only commits still permit alias repair', (t) => {
  const f = fixture(t)
  const before = f.packageCommit('1.0.0')
  const sha = f.commit('1.1.0')
  f.commit()
  const result = f.run(before, sha)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.output, 'aliases=true\n')
})

for (const version of ['1.2.3', '1.2.3-rc.1', '1.2.3+build.4']) {
  test(`accepts valid SemVer ${version}`, (t) => {
    const f = fixture(t)
    const result = f.run(zero, f.packageCommit(version))
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.tags, [`v${version}`])
  })
}

for (const version of [
  '01.2.3',
  '1.2',
  '1.2.3-01',
  '1.2.3\n',
  '1.2.3\ninjected=true',
  '$(touch injected)'
]) {
  test(`rejects invalid or injection version ${JSON.stringify(version)}`, (t) => {
    const f = fixture(t)
    const result = f.run(zero, f.packageCommit(version))
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Invalid package version/)
    assert.deepEqual(result.tags, [])
    assert.equal(result.output, '')
    assert.equal(f.git(f.source, 'ls-remote', '--tags', 'origin'), '')
  })
}

test('failure to fetch a nonzero before commit is not an initial release', (t) => {
  const f = fixture(t)
  const result = f.run('1'.repeat(40), f.packageCommit('1.0.0'))
  assert.notEqual(result.status, 0)
  assert.deepEqual(result.tags, [])
  assert.equal(result.output, '')
  assert.equal(f.git(f.source, 'ls-remote', '--tags', 'origin'), '')
})
