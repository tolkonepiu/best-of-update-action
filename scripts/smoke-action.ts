import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const root = await mkdtemp(path.join(os.tmpdir(), 'best-of-source-action-'))
try {
  const outputs = path.join(root, 'outputs')
  const projects = path.join(root, 'smoke-projects.yaml')
  await writeFile(outputs, '')
  await writeFile(
    projects,
    `
configuration:
  use_homepage: true
projects:
  - name: Visible project
    github_id: example/visible
    description: A complete static test project
    projectrank: 20
    star_count: 200
  - name: Excluded project
    github_id: example/excluded
    star_count: 0
    show: true
`
  )
  const timestamp = new Date().toISOString()
  const repository = {
    id: 'R_visible',
    name: 'visible',
    nameWithOwner: 'example/visible',
    description: 'Source action GitHub fixture',
    homepageUrl: null,
    createdAt: '2020-01-01T00:00:00Z',
    pushedAt: timestamp,
    licenseInfo: { spdxId: 'MIT' },
    isArchived: false,
    stargazers: { totalCount: 200 },
    forks: { totalCount: 1 },
    watchers: { totalCount: 1 },
    openIssues: { totalCount: 0 },
    closedIssues: { totalCount: 1 },
    pullRequests: { totalCount: 1 },
    defaultBranchRef: {
      target: {
        committedDate: timestamp
      }
    },
    releases: { totalCount: 1 }
  }
  const bootstrap = `
    const repository = ${JSON.stringify(repository)};
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/graphql')) {
        console.log('SMOKE_GITHUB_REQUEST');
        const body = JSON.parse(init.body);
        const excluded = body.variables.repo === 'excluded';
        return Response.json({data:{repository: excluded ? {
          ...repository,
          id: 'R_excluded',
          nameWithOwner: 'example/excluded',
          stargazers: {totalCount: 0}
        } : repository}});
      }
      const repo = url.includes('/repos/example/excluded/') ? 'excluded' : 'visible';
      if (url.endsWith('/license')) return Response.json({
        html_url: 'https://github.com/example/' + repo + '/blob/main/LICENSE'
      });
      if (url.includes('/releases?')) return Response.json([{
        tag_name: 'v1.0.0',
        published_at: repository.pushedAt,
        draft: false,
        prerelease: false,
        assets: [null, {download_count: 7}]
      }]);
      if (url.includes('/commits?')) return Response.json(
        [{commit: {committer: {date: repository.pushedAt}}}],
        {headers: {
          link: '<https://api.github.com/repos/example/' + repo + '/commits?page=' +
            (new URL(url).searchParams.has('since') ? 1 : 12) + '>; rel="last"'
        }}
      );
      if (url.includes('/contributors')) return Response.json([]);
      throw new Error('Unexpected smoke network request');
    };
    await import(${JSON.stringify(new URL('../src/index.ts', import.meta.url).href)});
  `
  const invoke = () =>
    spawnSync(process.execPath, ['--input-type=module', '--eval', bootstrap], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: root,
        GITHUB_OUTPUT: outputs,
        INPUT_PROJECTS_FILE: 'smoke-projects.yaml',
        INPUT_GITHUB_KEY: 'smoke-token'
      },
      encoding: 'utf8',
      timeout: 30_000
    })
  const success = invoke()
  assert.equal(success.status, 0, success.stdout + success.stderr)
  assert.equal(success.stdout.match(/SMOKE_GITHUB_REQUEST/g)?.length, 2)
  const markdown = await readFile(path.join(root, 'README.md'), 'utf8')
  assert.match(
    markdown,
    /href="https:\/\/github.com\/example\/visible">Visible project<\/a>/
  )
  assert.match(
    markdown,
    /href="https:\/\/github.com\/example\/visible\/blob\/main\/LICENSE">MIT<\/a>/
  )
  assert.match(
    markdown,
    /<details><summary>Show 1 hidden projects\.\.\.<\/summary>[\s\S]*Excluded project[\s\S]*?<\/details>/
  )
  assert.doesNotMatch(markdown, /href="\{\}"/)
  const changes = await readFile(path.join(root, 'latest-changes.md'), 'utf8')
  assert.match(changes, /Visible project/)
  assert.doesNotMatch(changes, /Excluded project/)
  assert.match(await readFile(outputs, 'utf8'), /project_count/)
  await writeFile(
    projects,
    'projects: [{github_id: example/bad, homepage: https://example.com}]\n'
  )
  const failure = invoke()
  assert.equal(failure.status, 1, failure.stdout + failure.stderr)
  assert.equal(await readFile(path.join(root, 'README.md'), 'utf8'), markdown)
  console.log(
    'Source action smoke: GitHub enrichment, null assets, outputs and failure preservation passed'
  )
} finally {
  await rm(root, { recursive: true, force: true })
}
