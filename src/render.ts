import { isPermissiveLicense, renderLicense } from './licenses.ts'
import { monthsSince } from './projects.ts'
import { providerDefinitions } from './providers/index.ts'
import type { Changes } from './history.ts'
import type { Config, Project, ProjectDocument } from './model.ts'
import type {
  ProviderDefinitions,
  ProviderPresentation
} from './providers/types.ts'

function text(value: string): string {
  return value
    .replace(
      /[&<>"']/g,
      (char) =>
        ({
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;'
        })[char]!
    )
    .replace(/([\\`*_[\]{}()!|#])/g, '\\$1')
    .replace(/[\r\n\t]+/g, ' ')
}

function metricText(value: string): string {
  return text(value.replace(/[\u0000-\u001f\u007f]/g, ' ')).replace(
    /\\([()])/g,
    '$1'
  )
}

function url(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u0020]/.test(value))
    return undefined
  try {
    const parsed = new URL(value)
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      return undefined
    return parsed.href.replace(/[<>"'\\`]/g, (char) => encodeURIComponent(char))
  } catch {
    return undefined
  }
}

function link(label: string, href: unknown): string {
  const valid = url(href)
  return valid ? `[${text(label)}](<${valid}>)` : text(label)
}

function html(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[char]!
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
  const value = presentation.select(project)
  return (
    url(value.url) ??
    (value.id && !/[\s<>`"'\\]/.test(value.id)
      ? url(presentation.href(value.id))
      : undefined)
  )
}

function projectUrl(
  project: Project,
  presentations: readonly ProviderPresentation[]
): string | undefined {
  return (
    url(project.homepage) ??
    presentations
      .map((presentation) => presentationUrl(project, presentation))
      .find(Boolean)
  )
}

function metrics(project: Project, config: Config, now: Date): string {
  const parts: string[] = []
  if (project.projectrank)
    parts.push(
      `${project.projectrank_placing === 1 ? '🥇' : project.projectrank_placing === 2 ? '🥈' : '🥉'}${project.projectrank}`
    )
  if (project.star_count) parts.push(` ⭐ ${compact(project.star_count)}`)
  const active = project.last_commit_pushed_at ?? project.updated_at
  const age = active ? monthsSince(active, now) : undefined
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
  else if (project.trending) parts.push(project.trending > 0 ? '📈' : '📉')
  else if (project.new_addition) parts.push('➕')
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

function row(
  project: Project,
  document: ProjectDocument,
  now: Date,
  presentations: readonly ProviderPresentation[],
  body = true,
  includeHidden = false
): string {
  if (
    project.ignore ||
    project.metadata?.github_unavailable ||
    (!includeHidden && project.show === false)
  )
    return ''
  const config = document.configuration
  let metadata = ''
  let licenseLength = 0
  if (!config.hide_project_license && !project.group && !project.resource) {
    const rawLicense = renderLicense(project)
    const warning =
      !config.hide_license_risk && !isPermissiveLicense(project.license)
    licenseLength =
      Array.from(rawLicense.replace(/\[([^\]]+)\]\(<[^>]+>\)/g, '$1')).length +
      (warning ? 1 : 0)
    const license = rawLicense.replace(
      /\[([^\]]+)\]\(<([^>]+)>\)/g,
      (_match, label: string, href: string) => {
        const safe = url(href)
        return safe ? `<a href="${html(safe)}">${label}</a>` : label
      }
    )
    metadata += ` <code>${warning ? '❗' : ''}${license}</code>`
  }
  for (const id of project.labels ?? []) {
    const label = document.labels.find((item) => item.label === id) ?? {
      label: id,
      name: id
    }
    if (label.ignore) continue
    const image = url(label.image)
    const badge = `<code>${image ? `<img src="${html(image)}" style="display:inline;" width="13" height="13">` : ''}${html(label.name ?? id)}</code>`
    const href = url(label.url)
    metadata += ` ${href ? `<a href="${html(href)}">${badge}</a>` : badge}`
  }
  const metric = metrics(project, config, now)
  const width = Math.max(
    config.max_description_length,
    105 -
      Array.from(project.name).length * 1.3 -
      Array.from(metric).length -
      (licenseLength ? licenseLength + 2 : 0) -
      (project.labels?.length ?? 0) * 5
  )
  const roundedWidth =
    width % 1 === 0.5 ? Math.round(width / 2) * 2 : Math.round(width)
  const desc = description(project, config, roundedWidth)
  const href = projectUrl(project, presentations)
  const name = href
    ? `<a href="${html(href)}">${html(project.name)}</a>`
    : html(project.name)
  const summary = `<b>${name}</b>${metric} - ${desc}${metadata}`
  if (project.resource)
    return `🔗&nbsp;<b>${name}</b>${metric}  ${desc ? `- ${desc}` : ''}${metadata}\n\n`
  if (!body) return `- ${summary}\n`
  let result = `<details><summary>${summary}</summary>\n\n`
  if (project.group) {
    const children = (project.projects ?? []).filter(
      (child) => !child.ignore && !child.metadata?.github_unavailable
    )
    const shown = children.filter((child) => child.show !== false)
    const hidden = children.length - shown.length
    result += children.length
      ? `\n---\n${shown.map((child) => row(child, document, now, presentations)).join('\n')}${hidden ? `\n<br>\n\n _${hidden} projects are hidden because they don't fulfill the minimal requirements._\n` : ''}\n---\n`
      : '- _Group does not have any projects._'
  } else {
    let hasDetails = false
    for (const presentation of presentations) {
      const { id, metrics, installUrl } = presentation.select(project)
      const href = presentationUrl(project, presentation)
      if (presentation.showWhen === 'id' ? !id : !href) continue
      hasDetails = true
      const details = metrics.flatMap((metric) => {
        if (!metric.value) return []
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
      result += `- ${safeHref ? `[${text(presentation.label)}](${safeHref})` : text(presentation.label)}${details.length ? ` (${details.join(' · ')})` : ''}${config.generate_install_hints ? ':' : ''}\n`
      if (
        config.generate_install_hints &&
        id &&
        /^[a-zA-Z0-9@][a-zA-Z0-9_@./:+-]*$/.test(id)
      ) {
        const command = presentation.install?.(id)
        if (command)
          result += `${presentation.installLeadingNewline ? '\n' : ''}\t\`\`\`\n\t${command}\n\t\`\`\`\n`
        if (url(installUrl)) result += `\t${link(id, installUrl)}\n`
      }
    }
    if (!hasDetails) result += '- _No project information available._\n'
  }
  return `${result}</details>\n`
}

function anchor(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9_-]/g, '')
}

export function renderList(
  document: ProjectDocument,
  visible: Project[],
  options: {
    header?: string
    footer?: string
    now?: Date
    registry?: ProviderDefinitions
  } = {}
): string {
  const config = document.configuration
  const now = options.now ?? new Date()
  const presentations = [...(options.registry ?? providerDefinitions)]
    .map((definition) => definition.presentation)
    .sort((a, b) => a.displayOrder - b.displayOrder)
  const ignored = new Set(
    document.categories
      .filter((category) => category.ignore)
      .map((category) => category.category)
  )
  const all = visible.flatMap((project) => [
    project,
    ...(project.projects ?? []).map((child) => ({
      ...child,
      group_id: child.group_id ?? project.group_id
    }))
  ])
  const eligible = all.filter(
    (project) =>
      !project.ignore &&
      !project.metadata?.github_unavailable &&
      !ignored.has(project.category ?? 'others')
  )
  const groups = new Set(
    eligible
      .filter((project) => project.group)
      .map((project) => project.group_id?.toLowerCase())
  )
  const selected = eligible
    .filter(
      (project) =>
        project.group ||
        !project.group_id ||
        !groups.has(project.group_id.toLowerCase())
    )
    .map((project) => ({
      ...project,
      projects: project.group
        ? eligible.filter(
            (child) =>
              !child.group &&
              !!child.group_id &&
              child.group_id.toLowerCase() === project.group_id?.toLowerCase()
          )
        : undefined
    }))
  const categories = [...document.categories]
  for (const project of selected) {
    const id = project.category ?? 'others'
    if (!categories.some((category) => category.category === id))
      categories.push({ category: id, title: id === 'others' ? 'Others' : id })
  }
  const displayed = categories.filter(
    (category) =>
      !category.ignore &&
      (!(config.hide_empty_categories || category.category === 'others') ||
        selected.some(
          (project) => (project.category ?? 'others') === category.category
        ))
  )
  const leaves = selected.flatMap((project) =>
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
  const categoryAnchor = (category: {
    category: string
    title: string
  }): string =>
    config.category_heading === 'simple'
      ? anchor(category.title)
      : /^[a-zA-Z0-9_-]+$/.test(category.category)
        ? category.category
        : anchor(category.category)
  let result = options.header ? `${template(options.header)}\n` : ''
  if (config.generate_toc) {
    result += `## Contents\n\n${displayed.map((category) => `- [${text(category.title)}](#${categoryAnchor(category)}) _${selected.filter((project) => (project.category ?? 'others') === category.category).length} projects_`).join('\n')}\n\n`
  }
  if (config.generate_legend) {
    result += `## Explanation\n- 🥇🥈🥉&nbsp; Combined project-quality score\n- ⭐️&nbsp; Star count from GitHub\n- 🐣&nbsp; New project _(less than ${config.project_new_months} months old)_\n- 💤&nbsp; Inactive project _(${config.project_inactive_months} months no activity)_\n- 💀&nbsp; Dead project _(${config.project_dead_months} months no activity)_\n- 🗄️&nbsp; Archived repository\n- 📈📉&nbsp; Project is trending up or down\n- ➕&nbsp; Project was recently added\n`
    if (!config.hide_project_license && !config.hide_license_risk)
      result += '- ❗️&nbsp; Warning _(e.g. missing/risky license)_\n'
    result +=
      '- 👨‍💻&nbsp; Contributors count from GitHub\n- 🔀&nbsp; Fork count from GitHub\n- 📋&nbsp; Issue count from GitHub\n- ⏱️&nbsp; Last update timestamp on package manager\n- 📥&nbsp; Download count from package manager\n- 📦&nbsp; Number of dependent projects\n'
    if (config.show_labels_in_legend)
      for (const label of document.labels) {
        const image = url(label.image)
        if (!label.ignore && label.description && image)
          result += `- <img src="${html(image)}" style="display:inline;" width="13" height="13">&nbsp; ${text(label.description)}\n`
      }
    result += '\n'
  }
  for (const category of displayed) {
    result += '<br>\n\n'
    result +=
      config.category_heading === 'simple'
        ? `## ${text(category.title)}\n\n`
        : `<h2 id='${categoryAnchor(category)}'>${text(category.title)}</h2>\n\n`
    result += `<a href="${config.generate_toc ? '#contents' : '#'}"><img align="right" width="15" height="15" src="https://raw.githubusercontent.com/primer/octicons/main/icons/arrow-up-16.svg" alt="Back to top"></a>\n\n`
    if (category.subtitle) result += `_${text(category.subtitle)}_\n\n`
    const entries = selected.filter(
      (item) => (item.category ?? 'others') === category.category
    )
    for (const project of entries.filter((item) => item.show !== false))
      result += row(project, document, now, presentations)
    const hidden = entries.filter((item) => item.show === false)
    if (hidden.length) {
      result += `<details><summary>Show ${hidden.length} hidden projects...</summary>\n\n`
      for (const project of hidden)
        result += row(project, document, now, presentations, false, true)
      result += '</details>\n'
    }
  }
  if (options.footer) result += template(options.footer)
  return result
}

export function renderChanges(
  changes: Changes,
  document: ProjectDocument,
  now = new Date(),
  registry: ProviderDefinitions = providerDefinitions
): string {
  let result = ''
  const presentations = [...registry]
    .map((definition) => definition.presentation)
    .sort((a, b) => a.displayOrder - b.displayOrder)
  for (const [title, explanation, projects] of [
    [
      '📈 Trending Up',
      'Projects that have a higher project-quality score compared to the last update. There might be a variety of reasons, such as increased downloads or code activity.',
      changes.up
    ],
    [
      '📉 Trending Down',
      'Projects that have a lower project-quality score compared to the last update. There might be a variety of reasons such as decreased downloads or code activity.',
      changes.down
    ],
    [
      '➕ Added Projects',
      'Projects that were recently added to this best-of list.',
      changes.added
    ]
  ] as const) {
    const rows = projects
      .map((project) => row(project, document, now, presentations, false))
      .filter(Boolean)
    if (rows.length)
      result += `## ${title}\n\n_${explanation}_\n\n${rows.join('')}\n`
  }
  return result || 'Nothing changed from last update.'
}
