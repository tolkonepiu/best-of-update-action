import {
  isPermissiveLicense,
  licensePresentation
} from '../ranking/licenses.ts'
import { html, httpUrl as url, markdown as text } from '../shared/escape.ts'
import { monthsSince } from '../shared/dates.ts'
import { monthsInactive } from '../ranking/projectrank.ts'
import { providers as defaultProviders } from '../providers/index.ts'
import type { Changes } from '../history/changes.ts'
import type { Config, Project, ProjectDocument } from '../model.ts'
import type { ProviderPresentation } from '../providers/index.ts'

function metricText(value: string): string {
  return text(value.replace(/[\u0000-\u001f\u007f]/g, ' ')).replace(
    /\\([()])/g,
    '$1'
  )
}

function compact(value: number): string {
  const rounded = Number(
    new Intl.NumberFormat('en-US', {
      maximumSignificantDigits: 2,
      roundingMode: 'halfEven',
      useGrouping: false
    }).format(value)
  )
  let number = rounded
  let magnitude = 0
  while (Math.abs(number) >= 1000 && magnitude < 4) {
    number /= 1000
    magnitude++
  }
  return `${Number(number.toFixed(6))}${['', 'K', 'M', 'B', 'T'][magnitude]}`
}

function presentationUrl(
  project: Project,
  presentation: ProviderPresentation
): string | undefined {
  const value = presentation.view(project)
  return (
    url(value.url) ??
    (value.id && !/[\s<>`"'\\]/.test(value.id)
      ? url(presentation.href(value.id))
      : undefined)
  )
}

function projectUrl(
  project: Project,
  config: Config,
  presentations: readonly ProviderPresentation[]
): string | undefined {
  return (
    (config.use_homepage ? url(project.homepage) : undefined) ??
    presentations
      .map((presentation) => presentationUrl(project, presentation))
      .find(Boolean)
  )
}

function metrics(
  project: Project,
  config: Config,
  now: Date,
  change?: Project
): string {
  const parts: string[] = []
  if (project.projectrank)
    parts.push(
      `${project.projectrank_placing === 1 ? '🥇' : project.projectrank_placing === 2 ? '🥈' : '🥉'}${project.projectrank}`
    )
  if (project.star_count) parts.push(` ⭐ ${compact(project.star_count)}`)
  const age = monthsInactive(project, now)
  if (
    age !== undefined &&
    config.project_dead_months > 0 &&
    age > config.project_dead_months
  )
    parts.push('💀')
  else if (
    age !== undefined &&
    config.project_inactive_months > 0 &&
    age > config.project_inactive_months
  )
    parts.push('💤')
  else if (
    project.created_at &&
    config.project_new_months > 0 &&
    monthsSince(project.created_at, now) > 0 &&
    monthsSince(project.created_at, now) <= config.project_new_months
  )
    parts.push('🐣')
  else if (project.metadata?.commercial === true) parts.push('💲')
  const trending = change?.trending ?? project.trending
  if (trending) parts.push(trending > 0 ? '📈' : '📉')
  if (change?.new_addition ?? project.new_addition) parts.push('➕')
  if (project.archived) parts.push('🗄️')
  return parts.length ? ` (${parts.join(' · ')})` : ''
}

function description(project: Project, config: Config, width: number): string {
  let value = (project.description ?? '').replace(/:[a-zA-Z_]*:/g, '').trim()
  if (config.ascii_description)
    value = value.replace(/[^\x00-\x7F]/g, '').trim()
  value = value.replace(/["'<>]/g, '')
  if (value && !value.endsWith('.')) value += '.'
  value = value.replace(/\s+/g, ' ').trim()
  for (const limit of [120, width]) {
    if (Array.from(value).length <= limit) continue
    const words = value.split(' ')
    let shortened = ''
    for (const word of words) {
      const next = shortened ? `${shortened} ${word}` : word
      if (Array.from(next).length + 2 > limit) break
      shortened = next
    }
    value = `${shortened}..`
  }
  return html(value)
}

interface RowOptions {
  /** Render a one-line bullet instead of an expandable details block. */
  summaryOnly?: boolean
  /** Render entries that failed the filters (used for collapsed sections). */
  includeHidden?: boolean
}

const changeSections = [
  [
    '📈 Trending Up',
    'Projects that have a higher project-quality score compared to the last update. There might be a variety of reasons, such as increased downloads or code activity.',
    'up'
  ],
  [
    '📉 Trending Down',
    'Projects that have a lower project-quality score compared to the last update. There might be a variety of reasons such as decreased downloads or code activity.',
    'down'
  ],
  [
    '➕ Added Projects',
    'Projects that were recently added to this best-of list.',
    'added'
  ]
] as const satisfies readonly (readonly [string, string, keyof Changes])[]

/** Renders projects of one document as best-of Markdown. */
export class MarkdownRenderer {
  private readonly document: ProjectDocument
  private readonly config: Config
  private readonly now: Date
  private readonly presentations: readonly ProviderPresentation[]
  private readonly changesById?: ReadonlyMap<string, Project>

  constructor(
    document: ProjectDocument,
    now: Date = new Date(),
    presentations: readonly ProviderPresentation[] = defaultProviders,
    changes?: Changes
  ) {
    this.document = document
    this.config = document.configuration
    this.now = now
    this.presentations = presentations
    if (changes)
      this.changesById = new Map(
        Object.values(changes)
          .flat()
          .map((project) => [project.github_id, project])
      )
  }

  list(projects: Project[], header = '', footer = ''): string {
    const { config } = this
    const byCategory = Map.groupBy(
      projects,
      (project) => project.category ?? 'others'
    )
    const categories = [...this.document.categories]
    for (const id of byCategory.keys()) {
      if (!categories.some((category) => category.category === id))
        categories.push({
          category: id,
          title: id === 'others' ? 'Others' : id
        })
    }
    const displayed = categories.filter(
      (category) =>
        !(config.hide_empty_categories || category.category === 'others') ||
        byCategory.has(category.category)
    )
    const leaves = projects.flatMap((project) =>
      project.group && project.show !== false
        ? (project.projects ?? [])
        : [project]
    )
    const counts: Record<string, number> = {
      project_count: leaves.length,
      category_count: displayed.filter(
        (category) => category.category !== 'others'
      ).length,
      stars_count: leaves.reduce(
        (sum, project) => sum + (project.star_count ?? 0),
        0
      )
    }
    const template = (value: string): string =>
      value.replace(
        /\{(project_count|category_count|stars_count)\}/g,
        (_match, key: string) => compact(counts[key])
      )
    let result = header ? `${template(header)}\n` : ''
    if (config.generate_toc) {
      result += `## Contents\n\n${displayed.map((category) => `- [${text(category.title)}](#${this.categoryAnchor(category)}) _${byCategory.get(category.category)?.length ?? 0} projects_`).join('\n')}\n\n`
    }
    if (config.generate_legend) result += this.legend()
    for (const category of displayed) {
      result += '<br>\n\n'
      result +=
        config.category_heading === 'simple'
          ? `## ${text(category.title)}\n\n`
          : `<h2 id='${this.categoryAnchor(category)}'>${text(category.title)}</h2>\n\n`
      result += `<a href="${config.generate_toc ? '#contents' : '#'}"><img align="right" width="15" height="15" src="https://raw.githubusercontent.com/primer/octicons/main/icons/arrow-up-16.svg" alt="Back to top"></a>\n\n`
      if (category.subtitle) result += `_${text(category.subtitle)}_\n\n`
      const entries = byCategory.get(category.category) ?? []
      for (const project of entries.filter((item) => item.show !== false))
        result += this.row(project)
      const hidden = entries.filter((item) => item.show === false)
      if (hidden.length) {
        result += `<details><summary>Show ${hidden.length} hidden projects...</summary>\n\n`
        for (const project of hidden)
          result += this.row(project, {
            summaryOnly: true,
            includeHidden: true
          })
        result += '</details>\n'
      }
    }
    if (footer) result += template(footer)
    return result
  }

  changes(changes: Changes): string {
    let result = ''
    for (const [title, explanation, key] of changeSections) {
      const rows = changes[key]
        .map((project) => this.row(project, { summaryOnly: true }))
        .filter(Boolean)
      if (rows.length)
        result += `## ${title}\n\n_${explanation}_\n\n${rows.join('')}\n`
    }
    return result || 'Nothing changed from last update.'
  }

  private legend(): string {
    const { config } = this
    let result = `## Explanation\n- 🥇🥈🥉&nbsp; Combined project-quality score\n- ⭐️&nbsp; Star count from GitHub\n- 🐣&nbsp; New project _(less than ${config.project_new_months} months old)_\n- 💤&nbsp; Inactive project _(${config.project_inactive_months} months no activity)_\n- 💀&nbsp; Dead project _(${config.project_dead_months} months no activity)_\n- 🗄️&nbsp; Archived repository\n- 📈📉&nbsp; Project is trending up or down\n- ➕&nbsp; Project was recently added\n`
    if (!config.hide_project_license && !config.hide_license_risk)
      result += '- ❗️&nbsp; Warning _(e.g. missing/risky license)_\n'
    result +=
      '- 👨‍💻&nbsp; Contributors count from GitHub\n- 🔀&nbsp; Fork count from GitHub\n- 📋&nbsp; Issue count from GitHub\n- ⏱️&nbsp; Last update timestamp on package manager\n- 📥&nbsp; Download count from package manager\n- 📦&nbsp; Number of dependent projects\n'
    if (config.show_labels_in_legend)
      for (const label of this.document.labels) {
        const image = url(label.image)
        if (label.description && image)
          result += `- <img src="${html(image)}" style="display:inline;" width="13" height="13">&nbsp; ${text(label.description)}\n`
      }
    return `${result}\n`
  }

  private categoryAnchor(category: { category: string; title: string }) {
    return this.config.category_heading === 'simple'
      ? anchor(category.title)
      : /^[a-zA-Z0-9_-]+$/.test(category.category)
        ? category.category
        : anchor(category.category)
  }

  private row(project: Project, options: RowOptions = {}): string {
    if (
      project.metadata?.github_unavailable ||
      (!options.includeHidden && project.show === false)
    )
      return ''
    const { config } = this
    const { badges, licenseLength } = this.badges(project)
    const metric = metrics(
      project,
      config,
      this.now,
      this.changesById?.get(project.github_id)
    )
    const displayName = project.name?.trim()
      ? project.name
      : (project.updated_github_id ?? project.github_id)
    const width = Math.max(
      config.max_description_length,
      105 -
        Array.from(displayName).length * 1.3 -
        Array.from(metric).length -
        (licenseLength ? licenseLength + 2 : 0) -
        (project.labels?.length ?? 0) * 5
    )
    const roundedWidth =
      width % 1 === 0.5 ? Math.round(width / 2) * 2 : Math.round(width)
    const desc = description(project, config, roundedWidth)
    const href = projectUrl(project, config, this.presentations)
    const name = href
      ? `<a href="${html(href)}">${html(displayName)}</a>`
      : html(displayName)
    if (project.resource)
      return `🔗&nbsp;<b>${name}</b>${metric}  ${desc ? `- ${desc}` : ''}${badges}\n\n`
    const summary = `<b>${name}</b>${metric} - ${desc}${badges}`
    if (options.summaryOnly) return `- ${summary}\n`
    const body = project.group ? this.groupBody(project) : this.details(project)
    return `<details><summary>${summary}</summary>\n\n${body}</details>\n`
  }

  private badges(project: Project): { badges: string; licenseLength: number } {
    const { config } = this
    let badges = ''
    let licenseLength = 0
    if (!config.hide_project_license && !project.group && !project.resource) {
      const { label, url: href, suffix } = licensePresentation(project)
      const warning =
        !config.hide_license_risk && !isPermissiveLicense(project.license)
      licenseLength = Array.from(label + suffix).length + (warning ? 1 : 0)
      const license =
        (href ? `<a href="${html(href)}">${html(label)}</a>` : html(label)) +
        html(suffix)
      badges += ` <code>${warning ? '❗' : ''}${license}</code>`
    }
    for (const id of project.labels ?? []) {
      const label = this.document.labels.find((item) => item.label === id) ?? {
        label: id,
        name: id
      }
      const image = url(label.image)
      const badge = `<code>${image ? `<img src="${html(image)}" style="display:inline;" width="13" height="13">` : ''}${html(label.name ?? id)}</code>`
      const href = url(label.url)
      badges += ` ${href ? `<a href="${html(href)}">${badge}</a>` : badge}`
    }
    return { badges, licenseLength }
  }

  private groupBody(group: Project): string {
    const children = (group.projects ?? []).filter(
      (child) => !child.metadata?.github_unavailable
    )
    if (!children.length) return '- _Group does not have any projects._'
    const shown = children.filter((child) => child.show !== false)
    const hidden = children.length - shown.length
    return `\n---\n${shown.map((child) => this.row(child)).join('\n')}${hidden ? `\n<br>\n\n _${hidden} projects are hidden because they don't fulfill the minimal requirements._\n` : ''}\n---\n`
  }

  private details(project: Project): string {
    let result = ''
    for (const presentation of this.presentations) {
      const { id, metrics } = presentation.view(project)
      const href = presentationUrl(project, presentation)
      if (presentation.showWhen === 'id' ? !id : !href) continue
      const details = metrics.flatMap((metric) => {
        if (!metric.value) return []
        if (metric.kind === 'text') return [metricText(metric.value)]
        if (metric.kind === 'number')
          return [
            `${metricText(metric.icon)} ${compact(metric.value)}${metricText(metric.suffix ?? '')}`
          ]
        return [
          `⏱️ ${metricText(metric.value.slice(0, 10).split('-').reverse().join('.'))}`
        ]
      })
      const safeHref = href?.replace(/[()]/g, (char) =>
        encodeURIComponent(char)
      )
      result += `- ${safeHref ? `[${text(presentation.label)}](${safeHref})` : text(presentation.label)}${details.length ? ` (${details.join(' · ')})` : ''}\n`
    }
    return result || '- _No project information available._\n'
  }
}

function anchor(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
}

export function renderList(
  document: ProjectDocument,
  projects: Project[],
  options: {
    header?: string
    footer?: string
    now?: Date
    providers?: readonly ProviderPresentation[]
    changes?: Changes
  } = {}
): string {
  return new MarkdownRenderer(
    document,
    options.now,
    options.providers,
    options.changes
  ).list(projects, options.header, options.footer)
}

export function renderChanges(
  changes: Changes,
  document: ProjectDocument,
  now = new Date(),
  presentations: readonly ProviderPresentation[] = defaultProviders
): string {
  return new MarkdownRenderer(document, now, presentations).changes(changes)
}
