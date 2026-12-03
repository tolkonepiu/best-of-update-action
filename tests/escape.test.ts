import assert from 'node:assert/strict'
import test from 'node:test'
import { html, httpUrl, markdown, validUrl } from '../src/escape.ts'
import { monthsForRate } from '../src/metadata.ts'
import { monthsSince } from '../src/projects.ts'

test('HTML and Markdown are distinct contexts', () => {
  assert.equal(
    html('<a title="x">& \'[a]*'),
    '&lt;a title=&quot;x&quot;&gt;&amp; &#39;[a]*'
  )
  assert.equal(markdown('<a>[a]*\nnext'), '&lt;a&gt;\\[a\\]\\* next')
})

test('one HTTP validator rejects credentials, control characters and protocols on any host', () => {
  for (const value of [
    undefined,
    {},
    '',
    'not a URL',
    'javascript:alert(1)',
    'file:///tmp/a',
    'https://user:pass@example.org/',
    'https://user@example.org/',
    'https://:pass@example.org/',
    'https://example.org/a\nb',
    ' https://example.org/',
    'https://example.org/a b'
  ]) {
    assert.equal(httpUrl(value), undefined)
    assert.equal(validUrl(value), false)
  }
  for (const value of [
    'https://bit.ly/a',
    'http://git.io/a',
    'https://example.org/a?q=1&b=2'
  ]) {
    assert.equal(httpUrl(value), value)
    assert.equal(validUrl(value), true)
  }
  assert.equal(
    httpUrl('https://example.org/<x>"`'),
    'https://example.org/%3Cx%3E%22%60'
  )
})

test('rate month clamp is separate from signed calendar age', () => {
  const now = new Date('2026-12-03T00:00:00Z')
  for (const [date, calendar, rate] of [
    ['2027-01-01', -1, 1],
    ['2026-12-01', 0, 1],
    ['2026-10-01', 2, 2]
  ] as const) {
    assert.equal(monthsSince(date, now), calendar)
    assert.equal(monthsForRate(date, now), rate)
  }
  assert.equal(monthsForRate(undefined, now), undefined)
  assert.equal(monthsForRate('invalid', now), undefined)
})
