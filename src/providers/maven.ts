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

function mavenFields(date: z.ZodType<string>) {
  return {
    maven_id: nonEmptyStringSchema.optional(),
    maven_url: nonEmptyStringSchema.optional(),
    maven_dependent_project_count: nonNegativeNumberSchema.optional(),
    maven_latest_release_published_at: date.optional()
  }
}

export const mavenDefinition: ProviderDefinition<
  'maven',
  ReturnType<typeof mavenFields>,
  false
> = {
  id: 'maven',
  monthlyDownloads: false,
  fields: mavenFields,
  create: (): MetadataProvider<Project, 'maven'> => new MavenProvider(),
  presentation: {
    displayOrder: 40,
    label: 'Maven',
    showWhen: 'id',
    select: (p) => ({
      id: p.maven_id,
      url: p.maven_url,
      metrics: [
        { kind: 'number', icon: '📦', value: p.maven_dependent_project_count },
        { kind: 'date', value: p.maven_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(
        id,
        (encoded) =>
          `https://central.sonatype.com/artifact/${encoded.replace(':', '/')}`,
        ':'
      ),
    install: (id) =>
      /^[\w.-]+:[\w.-]+$/.test(id)
        ? `<dependency>\n\t\t<groupId>${id.split(':')[0]}</groupId>\n\t\t<artifactId>${id.split(':')[1]}</artifactId>\n\t\t<version>[VERSION]</version>\n\t</dependency>`
        : ''
  }
}

export class MavenProvider implements MetadataProvider {
  readonly id = 'maven'
  supports(project: Project): boolean {
    return !!project.maven_id
  }
  async enrich(project: Project, _now: Date): Promise<Project> {
    if (!project.maven_id) return project
    const parts = project.maven_id.split(':')
    if (parts.length !== 2) throw new Error('Invalid Maven ID')
    const p = copyProject(project)
    p.maven_url ||= `https://central.sonatype.com/artifact/${parts.map((value) => packageId(value)).join('/')}`
    return p
  }
}
