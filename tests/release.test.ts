import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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
  function run(before: string, sha: string, breakRemote = false) {
    git(source, 'push', 'origin', 'main')
    git(root, 'clone', '--no-tags', '--depth=1', `file://${remote}`, checkout)
    if (git(checkout, 'rev-parse', 'HEAD') !== sha) {
      git(checkout, 'fetch', '--no-tags', '--depth=1', 'origin', sha)
      git(checkout, 'checkout', '--detach', sha)
    }
    if (breakRemote) {
      git(checkout, 'remote', 'set-url', 'origin', `file://${root}/missing.git`)
    }
    writeFileSync(output, '')
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/release.ts', import.meta.url))],
      {
        cwd: checkout,
        env: { ...env, BEFORE: before, GITHUB_SHA: sha, GITHUB_OUTPUT: output },
        encoding: 'utf8'
      }
    )
    return {
      ...result,
      output: readFileSync(output, 'utf8'),
      tags: git(checkout, 'tag').split('\n').filter(Boolean)
    }
  }
  return { git, remote, source, checkout, commit, packageCommit, run }
}

test('Renovate bumps only runtime libraries, never GitHub Actions or dev updates', () => {
  const config = parse(
    readFileSync(new URL('../.github/renovate.json5', import.meta.url), 'utf8')
  )
  assert.deepEqual(config.extends, ['config:best-practices', ':pinVersions'])
  assert.equal(config.dependencyDashboard, false)
  assert.equal(config.customManagers, undefined)
  assert.equal(config.bumpVersion, undefined)
  assert.equal(config.bumpVersions, undefined)
  const bumps = config.packageRules.filter(
    (rule: { bumpVersion?: string }) => rule.bumpVersion
  )
  assert.equal(bumps.length, 1)
  assert.deepEqual(bumps[0].matchManagers, ['npm'])
  assert.deepEqual(bumps[0].matchDepTypes, ['dependencies'])
  assert.equal(bumps[0].bumpVersion, 'patch')
  for (const rule of config.packageRules) {
    assert.equal(rule.bumpVersions, undefined)
    if (!rule.matchManagers || rule.matchManagers.includes('github-actions')) {
      assert.equal(rule.bumpVersion, undefined)
    }
  }
  const automerge = config.packageRules.find(
    (rule: { automerge?: boolean }) => rule.automerge
  )
  for (const type of [
    'minor',
    'patch',
    'pin',
    'digest',
    'lockFileMaintenance'
  ]) {
    assert.ok(automerge.matchUpdateTypes.includes(type))
  }
})

test('workflow isolates the event checkout and gates aliases in the same serialized job', () => {
  assert.ok(workflow.on.push.branches.includes('main'))
  assert.ok(workflow.on.push.paths.includes('package.json'))
  assert.equal(workflow.permissions.contents, 'write')
  assert.ok(workflow.concurrency.group)
  assert.equal(workflow.concurrency['cancel-in-progress'], false)
  const checkout = steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('actions/checkout@')
  )
  assert.equal(checkout.with.ref, '${{ github.sha }}')
  assert.equal(checkout.with['fetch-depth'], 1)
  assert.equal(checkout.with['fetch-tags'], false)
  assert.equal(release.env.BEFORE, '${{ github.event.before }}')
  assert.equal(release.run, 'node scripts/release.ts')
  const aliases = steps.find((step: { uses?: string }) =>
    step.uses?.startsWith('vweevers/additional-tags-action@')
  )
  assert.equal(aliases.if, "steps.version.outputs.aliases == 'true'")
  assert.ok(steps.indexOf(aliases) > steps.indexOf(release))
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

for (const [initial, version] of [
  ['zero before', '1.0.0'],
  ['missing previous package', '1.2.3-rc.1'],
  ['zero before', '1.2.3+build.4']
]) {
  test(`initial release: ${initial}, ${version}`, (t) => {
    const f = fixture(t)
    const before = initial === 'zero before' ? zero : f.commit()
    const sha = f.packageCommit(version)
    const result = f.run(before, sha)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.tags, [`v${version}`])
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

for (const laterVersion of ['1.2.0', undefined]) {
  test(`alias repair after ${laterVersion ?? 'documentation-only'} commit`, (t) => {
    const f = fixture(t)
    const before = f.packageCommit('1.0.0')
    const sha = f.commit('1.1.0')
    f.commit(laterVersion)
    const result = f.run(before, sha)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(result.tags, ['v1.1.0'])
    assert.equal(f.git(f.checkout, 'rev-parse', 'HEAD'), sha)
    assert.equal(result.output, laterVersion ? '' : 'aliases=true\n')
  })
}

for (const [version, before, breakRemote] of [
  ['01.2.3', zero, false],
  ['1.2.3\ninjected=true', zero, false],
  ['1.0.0', '1'.repeat(40), false],
  ['1.0.0', zero, true]
] as const) {
  test(`fails closed: ${JSON.stringify({ version, before, breakRemote })}`, (t) => {
    const f = fixture(t)
    const result = f.run(before, f.packageCommit(version), breakRemote)
    assert.notEqual(result.status, 0)
    if (version !== '1.0.0')
      assert.match(result.stderr, /Invalid package version/)
    assert.deepEqual(result.tags, [])
    assert.equal(result.output, '')
    assert.equal(f.git(f.source, 'ls-remote', '--tags', 'origin'), '')
  })
}
