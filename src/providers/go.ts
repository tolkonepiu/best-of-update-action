import type { Project } from '../model.ts'
import { copyProject } from '../metadata.ts'
import { packageId } from './ids.ts'
import type { MetadataProvider } from './types.ts'
import type { z } from 'zod'
import type { ProviderDefinition } from './types.ts'
import {
  nonEmptyStringSchema,
  nonNegativeNumberSchema
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function goFields(date: z.ZodType<string>) {
  return {
    go_id: nonEmptyStringSchema.optional(),
    go_url: nonEmptyStringSchema.optional(),
    go_dependent_project_count: nonNegativeNumberSchema.optional(),
    go_latest_release_published_at: date.optional()
  }
}

export const goDefinition: ProviderDefinition<
  'go',
  ReturnType<typeof goFields>,
  false
> = {
  id: 'go',
  monthlyDownloads: false,
  fields: goFields,
  create: (): MetadataProvider<Project, 'go'> => new GoProvider(),
  presentation: {
    displayOrder: 70,
    label: 'Go',
    showWhen: 'id',
    select: (p) => ({
      id: p.go_id,
      url: p.go_url,
      metrics: [
        { kind: 'number', icon: '📦', value: p.go_dependent_project_count },
        { kind: 'date', value: p.go_latest_release_published_at }
      ]
    }),
    href: (id) => packageUrl(id, (encoded) => `https://pkg.go.dev/${encoded}`),
    install: (id) => `go install ${id}`
  }
}

export class GoProvider implements MetadataProvider {
  readonly id = 'go'
  supports(project: Project): boolean {
    return !!project.go_id
  }
  async enrich(project: Project, _now: Date): Promise<Project> {
    if (!project.go_id) return project
    const p = copyProject(project)
    p.go_url ||= `https://pkg.go.dev/${packageId(project.go_id, true)}`
    return p
  }
}
