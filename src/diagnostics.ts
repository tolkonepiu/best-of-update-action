import type { z } from 'zod'

export function responseDiagnostics(response: Response): string {
  const contentType = response.headers
    .get('content-type')
    ?.split(';', 1)[0]
    .trim()
    .toLowerCase()
  const knownTypes = [
    'application/json',
    'text/html',
    'text/plain',
    'application/octet-stream'
  ]
  const requestId = response.headers.get('x-github-request-id')
  const length = response.headers.get('content-length')
  return [
    `status=${response.status}`,
    `contentType=${contentType === undefined ? 'missing' : knownTypes.includes(contentType) ? contentType : 'unknown'}`,
    ...(requestId && /^[a-fA-F0-9:-]{1,128}$/.test(requestId)
      ? [`requestId=${requestId}`]
      : []),
    ...(length && /^\d{1,15}$/.test(length)
      ? [`contentLength=${Number(length)}`]
      : [])
  ].join(', ')
}

export function jsonKind(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const kind = typeof value
  return ['object', 'string', 'number', 'boolean', 'undefined'].includes(kind)
    ? kind
    : 'unknown'
}

function valueAt(raw: unknown, path: readonly PropertyKey[]): unknown {
  if (path.length > 8) return undefined
  let value = raw
  for (const key of path) {
    if (value === null || typeof value !== 'object') return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) return undefined
    value = descriptor.value
  }
  return value
}

// Only GitHub's static object/array schemas may expose paths, never registry record keys.
export function schemaDiagnostics(
  raw: unknown,
  error: z.ZodError,
  staticPaths = false
): string {
  const issues = error.issues.slice(0, 5).map((issue, index) => {
    const path = staticPaths
      ? issue.path
          .slice(0, 8)
          .map((key) =>
            typeof key === 'number' && Number.isSafeInteger(key) && key >= 0
              ? String(key)
              : typeof key === 'string' &&
                  /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(key)
                ? key
                : '<key>'
          )
          .join('.') || '<root>'
      : `issue${index + 1}`
    const expected =
      issue.code === 'invalid_type' &&
      [
        'object',
        'array',
        'string',
        'number',
        'boolean',
        'undefined',
        'null',
        'int',
        'bigint',
        'date',
        'symbol',
        'function',
        'nan',
        'never',
        'void',
        'unknown',
        'any'
      ].includes(issue.expected)
        ? ` expected=${issue.expected}`
        : ''
    const actual =
      issue.path.length > 8 ? 'unknown' : jsonKind(valueAt(raw, issue.path))
    return `${path}:${issue.code}${expected} actual=${actual}`
  })
  const omitted =
    error.issues.length > 5 ? ` (+${error.issues.length - 5} omitted)` : ''
  return `root=${jsonKind(raw)}; ${issues.join(', ')}${omitted}`
}
