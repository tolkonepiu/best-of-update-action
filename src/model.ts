import type { z } from 'zod'
import type {
  categorySchema,
  configurationSchema,
  labelSchema
} from './document/configuration.ts'
import type {
  downloadSourceSchema,
  projectMetadataSchema
} from './document/project.ts'

export type { Project } from './document/project.ts'
import type { Project } from './document/project.ts'

export type LicenseInfo =
  | { status: 'spdx'; expression: string; raw: string; url?: string }
  | { status: 'custom'; raw: string; url: string }
  | { status: 'unknown'; raw: string; url?: string }
  | { status: 'none'; url?: string }
export type DownloadSource = z.infer<typeof downloadSourceSchema>
export type ProjectMetadata = z.infer<typeof projectMetadataSchema>
export type Config = z.infer<typeof configurationSchema>
export type Category = z.infer<typeof categorySchema>
export type Label = z.infer<typeof labelSchema>

export interface ProjectDocument {
  configuration: Config
  projects: Project[]
  categories: Category[]
  labels: Label[]
}
