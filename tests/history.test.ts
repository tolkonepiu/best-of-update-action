import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultConfig } from '../src/config.ts'
import { getChanges, parseHistory, writeHistory } from '../src/history.ts'
import type { Project } from '../src/model.ts'

test('legacy pandas CSV unnamed index, Python booleans, empty counts', () => {
  const projects = parseHistory(
    ",name,projectrank,show,star_count,labels\n0,Sample,10,True,,\"['one', 'two']\"\n1,Hidden,0,False,0,[]\n"
  )
  assert.deepEqual(projects, [
    { name: 'Sample', projectrank: 10, show: true, labels: ['one', 'two'] },
    { name: 'Hidden', projectrank: 0, show: false, star_count: 0, labels: [] }
  ])
})

test('CSV roundtrip preserves all flat rows, exact identities and metadata JSON', () => {
  const projects: Project[] = [
    {
      name: '=literal identity',
      projectrank: 0,
      show: false,
      description: 'comma, quote " and\nnewline',
      labels: ['a'],
      metadata: { arbitrary: ['a', 1], nested: { ok: true }, commercial: true }
    },
    {
      name: 'Visible',
      show: true,
      star_count: 0,
      license_info: { status: 'spdx', expression: 'MIT', raw: 'MIT' }
    }
  ]
  const csv = writeHistory(projects)
  assert.ok(csv.startsWith('name,projectrank,show,'))
  assert.deepEqual(parseHistory(csv), projects)
  assert.equal(writeHistory(parseHistory(csv)), csv)
  assert.throws(
    () => parseHistory('name,projectrank\nBroken,not-number\n'),
    /Invalid history number/
  )
})

test('CSV stores scores with one decimal without rounding the in-memory sort key', () => {
  const projects: Project[] = [
    { name: 'fractional', projectrank: 15, score: 15.149, monorepo: true },
    { name: 'integer', projectrank: 12, score: 12, monorepo: false }
  ]
  const csv = writeHistory(projects)
  assert.match(csv, /15\.1/)
  assert.match(csv, /12\.0/)
  assert.equal(projects[0]!.score, 15.149)
  assert.deepEqual(parseHistory(csv), [
    { ...projects[0], score: 15.1 },
    projects[1]
  ])
  assert.equal(writeHistory(parseHistory(csv)), csv)
  for (const value of ['-1', 'Infinity', 'not-number'])
    assert.throws(() => parseHistory(`name,score\ninvalid,${value}\n`))
})

test('history preserves pandas timestamps, unknown metrics and arbitrary CSV columns', () => {
  const timestamp = '2026-03-09 07:46:05+00:00'
  const projects = parseHistory(
    `Unnamed: 0,name,projectrank,star_count,monthly_downloads,created_at,extra_column,metadata\n0,Case,10.0,,NaN,${timestamp},untouched,"{""nested"":{""values"":[1,true,null]}}"\n1,case,-2,0,12,${timestamp},second,\n`
  )
  assert.deepEqual(projects, [
    {
      name: 'Case',
      projectrank: 10,
      created_at: timestamp,
      extra_column: 'untouched',
      metadata: { nested: { values: [1, true, null] } }
    },
    {
      name: 'case',
      projectrank: -2,
      star_count: 0,
      monthly_downloads: 12,
      created_at: timestamp,
      extra_column: 'second'
    }
  ])
  assert.deepEqual(parseHistory(writeHistory(projects)), projects)
})

test('history retains unknown columns named after inherited object properties', () => {
  const prototype = Object.getOwnPropertyDescriptors(Object.prototype)
  for (const key of ['constructor', 'toString']) {
    const projects = parseHistory(`name,${key}\nExample,legacy\n`)
    assert.deepEqual(projects, [{ name: 'Example', [key]: 'legacy' }])
    assert.ok(Object.hasOwn(projects[0], key))
    assert.equal(Object.getPrototypeOf(projects[0]), Object.prototype)
    assert.deepEqual(parseHistory(writeHistory(projects)), projects)
  }
  assert.deepEqual(
    Object.getOwnPropertyDescriptors(Object.prototype),
    prototype
  )
})

test('CSV representation belongs to fields, never to ID spellings or unknown column suffixes', () => {
  const projects = parseHistory(
    'name,npm_id,greasy_fork_id,legacy_count,legacy_enabled,description\n001,0002,003,0004,False,NaN\n'
  )
  assert.deepEqual(projects, [
    {
      name: '001',
      npm_id: '0002',
      greasy_fork_id: '003',
      legacy_count: '0004',
      legacy_enabled: 'False',
      description: 'NaN'
    }
  ])
  assert.equal(
    writeHistory(parseHistory(writeHistory(projects))),
    writeHistory(projects)
  )
})

test('history rejects malformed normalized records and impossible license-info variants', () => {
  const invalidRecords = [
    'name,show\nBroken,maybe\n',
    'name,star_count\nBroken,Infinity\n',
    'name,star_count\nBroken,-1\n',
    'name,created_at\nBroken,not-a-date\n',
    'name,metadata\nBroken,[]\n',
    'name,labels\nBroken,{}\n',
    'name,labels\nBroken,"[1]"\n',
    'name,license_info\nBroken,{}\n',
    'name,license_info\nBroken,"{""status"":""spdx""}"\n',
    'name,license_info\nBroken,"{""status"":""custom""}"\n',
    'name,license_info\nBroken,"{""status"":""invalid""}"\n',
    'name,license_info\nBroken,"{""status"":""none"",""expression"":""MIT""}"\n',
    'name,metadata\nBroken,"{""commercial"":""yes""}"\n'
  ]
  for (const csv of invalidRecords) {
    assert.throws(() => parseHistory(csv), csv)
  }
})

test('history roundtrips every valid license-info variant', () => {
  const projects: Project[] = [
    {
      name: 'SPDX',
      license_info: { status: 'spdx', expression: 'MIT', raw: 'MIT' }
    },
    {
      name: 'Custom',
      license_info: {
        status: 'custom',
        raw: 'Custom terms',
        url: 'https://example.org/license'
      }
    },
    {
      name: 'Unknown',
      license_info: { status: 'unknown', raw: 'NOASSERTION' }
    },
    { name: 'None', license_info: { status: 'none' } }
  ]
  assert.deepEqual(parseHistory(writeHistory(projects)), projects)
})

test('history preserves signed fan scores and historical shortened license URLs', () => {
  const projects: Project[] = [
    {
      name: 'Historical',
      projectrank: -3,
      greasy_fork_fan_score: -2,
      license: 'https://bit.ly/old-license',
      license_url: 'https://git.io/old-source'
    }
  ]
  assert.deepEqual(parseHistory(writeHistory(projects)), projects)
})

test('changes flatten eligible grouped children only, cap directions, ignore >10, no mutation', () => {
  const visible: Project[] = [
    {
      name: 'Group',
      group: true,
      projectrank: 10,
      projects: [
        { name: 'Child', projectrank: 12 },
        { name: 'Excluded', projectrank: 100, show: false }
      ]
    },
    { name: 'Up', projectrank: 13 },
    { name: 'Down', projectrank: 8 },
    { name: 'Down second', projectrank: 9 },
    { name: 'Huge', projectrank: 21 },
    { name: 'New', projectrank: 5 },
    { name: 'Resource', resource: true }
  ]
  const before = structuredClone(visible)
  const previous = ['Group', 'Child', 'Up', 'Down', 'Down second', 'Huge'].map(
    (name) => ({ name, projectrank: 10 })
  )
  const changes = getChanges(visible, previous, {
    ...defaultConfig,
    max_trending_projects: 1
  })
  assert.deepEqual(
    changes.added.map((project) => project.name),
    ['New']
  )
  assert.deepEqual(
    changes.up.map((project) => [project.name, project.trending]),
    [['Up', 3]]
  )
  assert.deepEqual(
    changes.down.map((project) => [project.name, project.trending]),
    [['Down', -2]]
  )
  assert.deepEqual(visible, before)
  assert.equal(changes.added[0]!.new_addition, true)
})
