import type { Project } from '../model.ts'
import type { z } from 'zod'
import type { Dependencies, HttpClient } from '../http.ts'
export type SchemaMode = 'input' | 'history'
export interface ProviderContext {
  http: HttpClient
  token: string
  deps: Dependencies
}

export interface MetadataProvider<
  P extends Project = Project,
  Id extends string = string
> {
  readonly id: Id
  supports(project: P): boolean
  enrich(project: P, now: Date): Promise<P>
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
  create(context: ProviderContext): MetadataProvider<P, Id>
  readonly presentation: ProviderPresentation<P>
}

export type DefinitionContract = ProviderDefinition<
  string,
  z.ZodRawShape,
  boolean
>
export type ProviderDefinitions = readonly DefinitionContract[]
