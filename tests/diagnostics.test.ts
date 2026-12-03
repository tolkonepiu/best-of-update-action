import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import {
  jsonKind,
  responseDiagnostics,
  schemaDiagnostics
} from '../src/diagnostics.ts'

test('safe diagnostics allow only bounded response metadata', () => {
  const summary = responseDiagnostics(
    new Response(null, {
      status: 502,
      headers: {
        'content-type': 'Application/JSON; private=secret',
        'content-length': '123',
        'x-github-request-id': 'E7DE:23BEA6:E4643:17AA5B:6B114E44',
        authorization: 'secret',
        'set-cookie': 'secret',
        link: 'https://secret'
      }
    })
  )
  assert.equal(
    summary,
    'status=502, contentType=application/json, requestId=E7DE:23BEA6:E4643:17AA5B:6B114E44, contentLength=123'
  )
  for (const id of ['secret', 'A'.repeat(129), 'A:0\nsecret']) {
    // A header-like stand-in also checks validation independently of Headers' newline rejection.
    const response = {
      status: 200,
      headers: new Map([
        ['content-type', 'application/secret+json; token=secret'],
        ['content-length', 'secret'],
        ['x-github-request-id', id]
      ])
    } as unknown as Response
    assert.equal(
      responseDiagnostics(response),
      'status=200, contentType=unknown'
    )
  }
  assert.equal(
    responseDiagnostics(new Response()),
    'status=200, contentType=missing'
  )
})

test('safe diagnostics report kinds without enum values, record keys or issue messages', () => {
  for (const [value, kind] of [
    [null, 'null'],
    [[], 'array'],
    [{}, 'object'],
    ['secret', 'string'],
    [1, 'number'],
    [true, 'boolean'],
    [undefined, 'undefined']
  ])
    assert.equal(jsonKind(value), kind)
  const raw = { secret_key: 'secret_value' }
  const parsed = z.record(z.string(), z.number()).safeParse(raw)
  assert.equal(parsed.success, false)
  if (parsed.success) throw new Error('expected invalid record')
  assert.equal(
    schemaDiagnostics(raw, parsed.error),
    'root=object; issue1:invalid_type expected=number actual=string'
  )
  const enumResult = z.enum(['secret_enum']).safeParse('secret_value')
  if (enumResult.success) throw new Error('expected invalid enum')
  assert.doesNotMatch(
    schemaDiagnostics('secret_value', enumResult.error),
    /secret/
  )
})

test('safe diagnostics cap issue counts, path sizes and traversal without invoking getters', () => {
  const parsed = z.array(z.number()).safeParse(Array(20).fill('secret'))
  if (parsed.success) throw new Error('expected invalid array')
  const summary = schemaDiagnostics([], parsed.error, true)
  assert.match(summary, /\(\+15 omitted\)/)
  assert.equal((summary.match(/invalid_type/g) ?? []).length, 5)
  const invalid = z.number().safeParse('secret')
  if (invalid.success) throw new Error('expected invalid number')
  const issue = invalid.error.issues[0]
  for (const path of [
    ['secret\ninjected'],
    ['a'.repeat(1000)],
    Array(1000).fill('safe'),
    ['__proto__', 'secret'],
    ['getter']
  ]) {
    const raw = Object.defineProperty({}, 'getter', {
      get() {
        throw new Error('getter must not execute')
      }
    })
    const summary = schemaDiagnostics(
      raw,
      new z.ZodError([{ ...issue, path }]),
      true
    )
    assert.ok(summary.length < 400)
    assert.doesNotMatch(summary, /injected|a{33}/)
    assert.match(summary, /actual=(undefined|unknown)/)
  }
})
