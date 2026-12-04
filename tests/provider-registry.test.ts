import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { parseDocument } from '../src/config.ts'
import { parseHistory, writeHistory } from '../src/history.ts'
import { copyProject, monthly } from '../src/metadata.ts'
import type { DownloadSource, Project } from '../src/model.ts'
import {
  createProviderContext,
  providerDefinitions
} from '../src/providers/index.ts'
import type { ProviderDefinition } from '../src/providers/types.ts'
import { createDownloadSourceSchema } from '../src/providers/registry.ts'
import {
  createProjectSchemas,
  type ProjectFor
} from '../src/schemas/project.ts'
import { historyField, nonEmptyStringSchema } from '../src/schemas/scalars.ts'
import { renderList } from '../src/render.ts'
import { run } from '../src/runner.ts'

function dummyFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  return {
    dummy_id: nonEmptyStringSchema.optional(),
    dummy_channel: z.enum(['alpha', 'beta']).optional(),
    demo_signal: historyField(z.number().optional(), mode, 'number'),
    demo_enabled: historyField(z.boolean().optional(), mode, 'boolean'),
    demo_config: historyField(z.array(z.string()).optional(), mode, 'json'),
    demo_options: historyField(
      z.strictObject({ retries: z.number() }).optional(),
      mode,
      'json'
    ),
    demo_date: date.optional()
  }
}

type DummyProject = Project &
  z.infer<z.ZodObject<ReturnType<typeof dummyFields>>> & {
    metadata?: {
      monthly_download_sources?: Partial<
        Record<DownloadSource | 'dummy', number>
      >
    }
  }

const dummyDefinition: ProviderDefinition<
  'dummy',
  ReturnType<typeof dummyFields>,
  true,
  DummyProject
> = {
  id: 'dummy',
  monthlyDownloads: true,
  fields: dummyFields,
  enrich: async (project) => {
    const copy = copyProject(project)
    const runs = z
      .number()
      .int()
      .nonnegative()
      .parse(copy.metadata?.demo_runs ?? 0)
    copy.metadata = { ...copy.metadata, demo_runs: runs + 1 }
    copy.demo_signal = 42
    copy.demo_enabled = true
    monthly(copy, 'dummy', 7)
    return copy
  },
  presentation: {
    displayOrder: 90,
    label: 'Dummy',
    showWhen: 'id',
    select: (project) => ({
      id: project.dummy_id,
      metrics: [{ kind: 'number', icon: '📥', value: project.demo_signal }]
    }),
    href: (id) => `https://dummy.example/packages/${encodeURIComponent(id)}`
  }
}

const registry = [...providerDefinitions, dummyDefinition] as const
const now = new Date('2026-12-03T12:00:00Z')
const fixture = `
configuration:
  min_projectrank: 0
  min_stars: 0
  min_description_length: 0
  require_license: false
  project_dead_months: 0
projects:
  - name: Example
    github_id: example/project
    projectrank: 3
    dummy_id: example
    dummy_channel: alpha
    demo_signal: 3
    demo_enabled: false
    demo_config: [one, two]
    demo_options: {retries: 2}
    demo_date: '2026-12-01'
    monthly_downloads: 10
    metadata:
      monthly_download_sources: {dummy: 2, npm: 4}
`

test('one additional definition registers strict YAML fields and exact inferred scalar types', () => {
  for (const [field, value] of [
    ['dummy_id', 'example'],
    ['dummy_channel', 'alpha'],
    ['demo_signal', '3'],
    ['demo_enabled', 'false'],
    ['demo_config', '[one]'],
    ['demo_options', '{retries: 2}'],
    ['demo_date', "'2026-12-01'"]
  ]) {
    assert.throws(() =>
      parseDocument(
        `projects: [{github_id: example/project, name: Example, ${field}: ${value}}]`
      )
    )
  }
  const document = parseDocument(fixture, registry)
  const project: ProjectFor<typeof registry> = document.projects[0]
  const signal: number | undefined = project.demo_signal
  const enabled: boolean | undefined = project.demo_enabled
  const config: string[] | undefined = project.demo_config
  const options: { retries: number } | undefined = project.demo_options
  const source: number | undefined =
    project.metadata?.monthly_download_sources?.dummy
  assert.deepEqual(
    [signal, enabled, config, options, source],
    [3, false, ['one', 'two'], { retries: 2 }, 2]
  )
  // @ts-expect-error Default projects must not silently acquire unregistered fields.
  const unregistered: Project['demo_signal'] = 1
  void unregistered
  // @ts-expect-error The registered number must not become unknown or any.
  const wrong: string = project.demo_signal
  void wrong
  for (const text of [
    fixture.replace('demo_signal: 3', 'demo_signal: nope'),
    fixture.replace('demo_signal: 3', 'demo_signal: "3"'),
    fixture.replace('dummy_channel: alpha', 'dummy_channel: invalid'),
    fixture.replace('demo_enabled: false', 'demo_enabled: nope'),
    fixture.replace('demo_enabled: false', 'demo_enabled: "false"'),
    fixture.replace('[one, two]', '[one, 2]'),
    fixture.replace('{retries: 2}', '{retries: nope}'),
    fixture.replace("'2026-12-01'", "'yesterday'"),
    fixture.replace('dummy: 2', 'unregistered: 2')
  ])
    assert.throws(() => parseDocument(text, registry))
  assert.ok(createDownloadSourceSchema(registry).safeParse('dummy').success)
  assert.ok(
    !createDownloadSourceSchema(providerDefinitions).safeParse('dummy').success
  )
})

test('registered fake collector, monthly replacement, typed CSV and Markdown need no other wiring', async () => {
  const document = parseDocument(fixture, registry)
  let project: DummyProject = document.projects[0]
  const context = createProviderContext('', {}, now)
  for (const provider of registry) {
    if (
      provider.id !== 'github' &&
      provider.enrich &&
      provider.presentation.select(project).id
    )
      project = await provider.enrich(project, context)
  }
  assert.equal(project.demo_signal, 42)
  assert.equal(project.demo_enabled, true)
  assert.equal(project.monthly_downloads, 15)
  assert.equal(project.metadata?.demo_runs, 1)
  assert.deepEqual(project.metadata?.monthly_download_sources, {
    dummy: 7,
    npm: 4
  })
  assert.equal(document.projects[0].monthly_downloads, 10)
  const csv = writeHistory([project])
  const restored = parseHistory(csv, registry)
  const typedSignal: number | undefined = restored[0].demo_signal
  const typedFlag: boolean | undefined = restored[0].demo_enabled
  assert.deepEqual([typedSignal, typedFlag], [42, true])
  assert.deepEqual(restored, [project])
  assert.equal(restored[0].dummy_channel, 'alpha')
  assert.equal(writeHistory(restored), csv)
  const markdown = renderList(document, restored, { now, registry })
  assert.match(markdown, /href="https:\/\/github.com\/example\/project"/)
  assert.match(
    markdown,
    /\[Dummy\]\(https:\/\/dummy\.example\/packages\/example\) \(📥 42\)/
  )
  assert.equal(
    parseHistory(
      csv.replace('2026-12-01', '2026-12-01 07:46:05+00:00'),
      registry
    )[0].demo_date,
    '2026-12-01 07:46:05+00:00'
  )
})

test('registry flows through runner YAML, factories, previous history, CSV and both Markdown paths', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Registry integration must not make HTTP requests')
  })
  const root = await mkdtemp(path.join(tmpdir(), 'best-of-registry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(path.join(root, 'projects.yaml'), fixture)
  await mkdir(path.join(root, 'history'))
  await writeFile(
    path.join(root, 'history/2026-12-02_projects.csv'),
    writeHistory([
      { ...parseDocument(fixture, registry).projects[0], projectrank: 0 }
    ])
  )
  const result = await run({
    workspace: root,
    registry,
    providers: [dummyDefinition],
    now
  })
  const rows = parseHistory(
    await readFile(path.join(root, result.history_file), 'utf8'),
    registry
  )
  assert.equal(rows[0].demo_signal, 42)
  assert.equal(rows[0].demo_enabled, true)
  assert.deepEqual(rows[0].demo_config, ['one', 'two'])
  assert.deepEqual(rows[0].demo_options, { retries: 2 })
  assert.equal(rows[0].monthly_downloads, 15)
  assert.equal(rows[0].metadata?.demo_runs, 1)
  const readme = await readFile(path.join(root, result.output_file), 'utf8')
  assert.match(
    readme,
    /\[Dummy\]\(https:\/\/dummy\.example\/packages\/example\)/
  )
  assert.match(readme, /href="https:\/\/github.com\/example\/project"/)
  const changes = await readFile(path.join(root, result.updates_file), 'utf8')
  assert.match(changes, /href="https:\/\/github.com\/example\/project"/)
  assert.equal(
    await readFile(path.join(root, 'history/2026-12-03_changes.md'), 'utf8'),
    changes
  )
  const files = [
    result.output_file,
    result.history_file,
    result.updates_file,
    'history/2026-12-03_changes.md'
  ]
  const before = await Promise.all(
    files.map((file) => readFile(path.join(root, file), 'utf8'))
  )
  const malformed = fixture.replace(
    'monthly_download_sources:',
    'demo_runs: invalid\n      monthly_download_sources:'
  )
  assert.equal(
    parseDocument(malformed, registry).projects[0].metadata?.demo_runs,
    'invalid'
  )
  await writeFile(path.join(root, 'projects.yaml'), malformed)
  await assert.rejects(
    run({ workspace: root, registry, providers: [dummyDefinition], now }),
    /Metadata collection failed.*via dummy/
  )
  assert.deepEqual(
    await Promise.all(
      files.map((file) => readFile(path.join(root, file), 'utf8'))
    ),
    before
  )
})

test('registry rejects duplicate IDs, duplicate fields and core-field collisions', () => {
  assert.throws(
    () => createProjectSchemas([...registry, dummyDefinition]),
    /Duplicate provider ID/
  )
  assert.throws(
    () =>
      createProjectSchemas([
        ...registry,
        { ...dummyDefinition, id: 'duplicate' }
      ]),
    /Duplicate provider field/
  )
  assert.throws(
    () =>
      createProjectSchemas([
        ...providerDefinitions,
        { ...dummyDefinition, fields: () => ({ name: z.string() }) }
      ]),
    /collides with core field/
  )
})
