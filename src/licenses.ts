import parse from 'spdx-expression-parse'
import ids from 'spdx-license-ids/index.json' with { type: 'json' }
import deprecatedIds from 'spdx-license-ids/deprecated.json' with { type: 'json' }
import { html, httpUrl, markdown } from './escape.ts'
import type { LicenseInfo, Project } from './model.ts'

export const defaultAllowedLicenses = [
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-3-Clause',
  'GPL-3.0',
  'GPL-2.0',
  'MPL-2.0',
  'BSD-2-Clause',
  'LGPL-3.0',
  'AGPL-3.0',
  'Unlicense',
  'EPL-2.0',
  'CC-BY-SA-4.0',
  'PSF-2.0'
]

export function normalizeLicense(
  value?: string,
  evidenceUrl?: string
): LicenseInfo {
  const raw = value?.trim()
  const url = httpUrl(evidenceUrl)
  if (!raw) return { status: 'none', ...(url ? { url } : {}) }
  const customUrl = httpUrl(raw)
  if (customUrl) return { status: 'custom', raw, url: url ?? customUrl }
  if (/^(NOASSERTION|NONE|UNLICENSED)$/i.test(raw)) {
    return { status: 'unknown', raw, ...(url ? { url } : {}) }
  }
  let expression = raw
  try {
    parse(expression)
  } catch {
    const matched = [...ids, ...deprecatedIds].find(
      (id) => id.toLowerCase() === raw.toLowerCase()
    )
    if (!matched) return { status: 'unknown', raw, ...(url ? { url } : {}) }
    expression = matched
    try {
      parse(expression)
    } catch {
      return { status: 'unknown', raw, ...(url ? { url } : {}) }
    }
  }
  return { status: 'spdx', expression, raw, ...(url ? { url } : {}) }
}

// @types omits the parser's WITH exception field.
type Expression =
  | (parse.LicenseInfo & { exception?: string })
  | {
      conjunction: 'and' | 'or'
      left: Expression
      right: Expression
    }

function expressionText(node: Expression): string {
  if ('conjunction' in node) {
    return `(${expressionText(node.left)} ${node.conjunction.toUpperCase()} ${expressionText(node.right)})`
  }
  return `${node.license}${node.plus ? '+' : ''}${node.exception ? ` WITH ${node.exception}` : ''}`
}

export function licenseAllowed(
  value: string | undefined,
  allowed: string[]
): boolean {
  if (allowed.includes('all')) return true
  const info = normalizeLicense(value)
  if (info.status !== 'spdx') return !!value && allowed.includes(value)
  const approved = new Set(
    allowed.map((license) => {
      const normalized = normalizeLicense(license)
      return normalized.status === 'spdx'
        ? expressionText(parse(normalized.expression))
        : license
    })
  )
  function accepts(node: Expression): boolean {
    if (approved.has(expressionText(node))) return true
    if ('conjunction' in node) {
      return node.conjunction === 'and'
        ? accepts(node.left) && accepts(node.right)
        : accepts(node.left) || accepts(node.right)
    }
    return false
  }
  return accepts(parse(info.expression))
}

const permissive = new Set([
  'MIT',
  'Apache-2.0',
  'ISC',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'Unlicense',
  'MPL-2.0',
  'EPL-2.0',
  'CC-BY-SA-4.0',
  'PSF-2.0'
])

export function isPermissiveLicense(value?: string): boolean {
  const info = normalizeLicense(value)
  return (
    info.status === 'spdx' && licenseAllowed(info.expression, [...permissive])
  )
}

export function licensePresentation(project: Project): {
  label: string
  url?: string
  suffix: string
} {
  const info = normalizeLicense(project.license, project.license_url)
  let label: string
  switch (info.status) {
    case 'spdx':
      label = expressionText(parse(info.expression))
      break
    case 'custom':
      label = 'Custom'
      break
    case 'unknown':
      label = 'Unknown'
      break
    case 'none':
      label = 'Unlicensed'
      break
  }
  let suffix = ''
  if (project.license_scope) suffix += ` — scope: ${project.license_scope}`
  if (project.license_note) suffix += ` — ${project.license_note}`
  return { label, url: info.url, suffix: suffix.replace(/[\r\n\t]+/g, ' ') }
}

export function renderLicense(project: Project): string {
  const { label, url, suffix } = licensePresentation(project)
  return (url ? `[${html(label)}](<${url}>)` : html(label)) + markdown(suffix)
}
