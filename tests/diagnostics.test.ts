import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import {
  responseDiagnostics,
  schemaDiagnostics
} from '../src/shared/diagnostics.ts'

test('response diagnostics report status and GitHub request ID only', () => {
  assert.equal(
    responseDiagnostics(
      new Response(null, {
        status: 502,
        headers: {
          'x-github-request-id': 'E7DE:23BEA6:E4643',
          authorization: 'secret',
          'set-cookie': 'secret'
        }
      })
    ),
    'status=502, requestId=E7DE:23BEA6:E4643'
  )
  assert.equal(responseDiagnostics(new Response()), 'status=200')
})

test('schema diagnostics describe paths and types without values', () => {
  const parsed = z
    .object({ data: z.object({ last_month: z.number() }) })
    .safeParse({ data: { last_month: 'secret-value' } })
  assert.ok(!parsed.success)
  const summary = schemaDiagnostics(parsed.error)
  assert.match(summary, /data\.last_month/)
  assert.match(summary, /expected number/)
  assert.doesNotMatch(summary, /secret-value|\n/)
  const many = z.array(z.number()).safeParse(Array(500).fill('x'))
  assert.ok(!many.success)
  assert.ok(schemaDiagnostics(many.error).length <= 500)
})
