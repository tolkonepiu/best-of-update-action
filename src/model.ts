import type { z } from 'zod'
import type { ProviderDefinitions } from './providers/types.ts'
import type { ProjectFor } from './schemas/project.ts'
import type {
  categorySchema,
  configurationSchema,
  labelSchema
} from './schemas/configuration.ts'
import type {
  downloadSourceSchema,
  projectFieldsSchema,
  projectMetadataSchema
} from './schemas/project.ts'

export type LicenseInfo =
  | { status: 'spdx'; expression: string; raw: string; url?: string }
  | { status: 'custom'; raw: string; url: string }
  | { status: 'unknown'; raw: string; url?: string }
  | { status: 'none'; url?: string }
export type DownloadSource = z.infer<typeof downloadSourceSchema>
export type ReleaseDownloads =
  | { status: 'complete'; total: number; monthly?: number }
  | { status: 'incomplete' }
export type ProjectMetadata = z.infer<typeof projectMetadataSchema>

export interface Project extends z.infer<typeof projectFieldsSchema> {
  projects?: Project[]
}

export type Config = z.infer<typeof configurationSchema>
export type Category = z.infer<typeof categorySchema>
export type Label = z.infer<typeof labelSchema>

export interface ProjectDocument {
  configuration: Config
  projects: Project[]
  categories: Category[]
  labels: Label[]
}

export interface ProjectDocumentFor<D extends ProviderDefinitions> {
  configuration: Config
  projects: ProjectFor<D>[]
  categories: Category[]
  labels: Label[]
}
