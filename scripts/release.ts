import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { valid } from 'semver'

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8' }).trim()
const packageVersion = (json: string): unknown => JSON.parse(json).version
const { BEFORE, GITHUB_SHA, GITHUB_OUTPUT } = process.env
if (!BEFORE || !GITHUB_SHA || !GITHUB_OUTPUT) {
  throw new Error('BEFORE, GITHUB_SHA and GITHUB_OUTPUT are required')
}
const version = packageVersion(readFileSync('package.json', 'utf8'))
// semver.valid omits build metadata; the exact tag retains it.
if (typeof version !== 'string' || valid(version) !== version.split('+')[0]) {
  throw new Error('Invalid package version')
}
// The alias action tags HEAD and force-pushes every local tag.
if (git('rev-parse', 'HEAD') !== GITHUB_SHA || git('tag')) {
  throw new Error('Release requires the event checkout with no local tags')
}
let previous: unknown
if (!/^0+$/.test(BEFORE)) {
  git('fetch', '--no-tags', '--depth=1', 'origin', BEFORE)
  if (git('ls-tree', '--name-only', BEFORE, '--', 'package.json')) {
    previous = packageVersion(git('show', `${BEFORE}:package.json`))
  }
}
if (version !== previous) {
  const tag = `refs/tags/v${version}`
  if (git('ls-remote', '--tags', 'origin', tag)) {
    git('fetch', '--no-tags', '--depth=1', 'origin', `${tag}:${tag}`)
    if (git('rev-parse', `${tag}^{commit}`) !== GITHUB_SHA) {
      throw new Error(
        `Version tag already points to another commit: v${version}`
      )
    }
  } else {
    git('tag', `v${version}`, GITHUB_SHA)
    git('push', 'origin', `${tag}:${tag}`)
  }
  git('fetch', '--no-tags', '--depth=1', 'origin', 'refs/heads/main')
  if (packageVersion(git('show', 'FETCH_HEAD:package.json')) === version) {
    appendFileSync(GITHUB_OUTPUT, 'aliases=true\n')
  }
}
