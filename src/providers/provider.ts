import type { HttpClient } from '../shared/http.ts'
import type { DownloadSource, Project } from '../model.ts'
import type { GitHubClient } from './github/client.ts'

export interface ProviderContext {
  now: Date
  http: HttpClient
  github: GitHubClient
  signal?: AbortSignal
}

export type ProviderMetric =
  | { kind: 'number'; icon: string; value?: number; suffix?: string }
  | { kind: 'text'; value: string }
  | { kind: 'date'; value?: string }

/** A provider's identity and metrics for one project. */
export interface ProviderView {
  id?: string
  url?: string
  metrics: readonly ProviderMetric[]
}

/** What the renderer needs to show a provider's details line. */
export interface ProviderPresentation {
  readonly label: string
  /** Show the line when the project has an ID, or only when a link resolves. */
  readonly showWhen: 'id' | 'url'
  view(project: Project): ProviderView
  href(id: string): string | undefined
}

/** What the runner needs to collect metadata. */
export interface MetadataCollector {
  readonly id: string
  view(project: Project): ProviderView
  enrich(project: Project, context: ProviderContext): Promise<Project>
}

export abstract class Provider
  implements ProviderPresentation, MetadataCollector
{
  abstract readonly id: DownloadSource
  abstract readonly label: string
  readonly showWhen: 'id' | 'url' = 'id'

  abstract view(project: Project): ProviderView
  abstract href(id: string): string | undefined
  abstract enrich(project: Project, context: ProviderContext): Promise<Project>
}

/** A package registry whose public page lives at `pageUrl(encodedId)`. */
export abstract class PackageProvider extends Provider {
  protected abstract pageUrl(encodedId: string): string

  href(id: string): string | undefined {
    if (!id || /[\s<>`"'\\]/.test(id)) return undefined
    return this.pageUrl(id.split('/').map(encodeURIComponent).join('/'))
  }
}

/** URL-encodes a package ID, rejecting anything that could escape its path. */
export function encodePackageId(value: string, allowSlash = false): string {
  if (
    !value ||
    /[\s?#\\]/.test(value) ||
    value.includes('://') ||
    value.split('/').some((s) => !s || s === '.' || s === '..') ||
    (!allowSlash && value.includes('/'))
  ) {
    throw new Error('Invalid registry package ID')
  }
  return value.split('/').map(encodeURIComponent).join('/')
}
