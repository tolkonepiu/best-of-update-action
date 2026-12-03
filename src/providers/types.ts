import type { providerDefinitions } from './index.ts'
import type { Project } from '../model.ts'
import type { z } from 'zod'
import type { HttpClient } from '../http.ts'

export type ProviderId = (typeof providerDefinitions)[number]['id']
export type SchemaMode = 'input' | 'history'

export interface ProviderContext {
  now: Date
  http: HttpClient
  warn?: (message: string) => void
  signal?: AbortSignal
  previous?: Project
  singleDownloadSource?: string
  github: {
    enrich(
      project: Project,
      now: Date,
      previous?: Project,
      allowLegacyAggregate?: boolean
    ): Promise<Project>
  }
}

export type PresentationMetric =
  | { kind: 'number'; icon: string; value?: number; suffix?: string }
  | { kind: 'date'; value?: string }

export interface PresentationValues {
  id?: string
  url?: string
  metrics: readonly PresentationMetric[]
  installUrl?: string
}

export interface ProviderPresentation<P extends Project = Project> {
  displayOrder: number
  label: string
  showWhen: 'id' | 'url'
  select(project: P): PresentationValues
  href(rawId: string): string | undefined
  install?(rawId: string): string | undefined
  installLeadingNewline?: boolean
}

export interface ProviderDefinition<
  Id extends string,
  Fields extends z.ZodRawShape,
  Monthly extends boolean,
  P extends Project = Project
> {
  readonly id: Id
  readonly monthlyDownloads: Monthly
  fields(date: z.ZodType<string>, mode: SchemaMode): Fields
  enrich?(project: P, context: ProviderContext): Promise<P>
  readonly presentation: ProviderPresentation<P>
}

export type DefinitionContract = ProviderDefinition<
  string,
  z.ZodRawShape,
  boolean
>
export type ProviderDefinitions = readonly DefinitionContract[]
