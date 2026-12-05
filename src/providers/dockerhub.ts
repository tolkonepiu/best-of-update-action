import { z } from 'zod'
import { monthsForRate } from '../shared/dates.ts'
import { copyProject, mergeDate, monthly } from '../shared/merge.ts'
import type { Project } from '../model.ts'
import { metric, nonEmptyStringSchema, timestamp } from '../document/scalars.ts'
import {
  PackageProvider,
  encodePackageId,
  type ProviderContext,
  type ProviderView
} from './provider.ts'

const repositorySchema = z
  .object({
    name: z.string().optional(),
    last_updated: timestamp.nullish(),
    date_registered: timestamp.nullish(),
    star_count: metric.optional(),
    pull_count: metric.optional()
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.star_count !== undefined ||
      value.pull_count !== undefined
  )

export class DockerHubProvider extends PackageProvider {
  readonly id = 'dockerhub'
  readonly label = 'Docker Hub'

  view(p: Project): ProviderView {
    return {
      id: p.dockerhub_id,
      url: p.dockerhub_url,
      metrics: [
        { kind: 'number', icon: '📥', value: p.dockerhub_pulls },
        { kind: 'number', icon: '⭐', value: p.dockerhub_stars },
        { kind: 'date', value: p.dockerhub_latest_release_published_at }
      ]
    }
  }

  protected pageUrl(encodedId: string): string {
    return `https://hub.docker.com/r/${encodedId}`
  }

  async enrich(
    project: Project,
    { http, now }: ProviderContext
  ): Promise<Project> {
    const rawId = nonEmptyStringSchema.parse(project.dockerhub_id)
    const official = !rawId.includes('/')
    const id = official ? `library/${rawId}` : rawId
    if (id.split('/').length !== 2) throw new Error('Invalid Docker Hub ID')
    const encoded = encodePackageId(id, true)
    const p = copyProject(project)
    p.dockerhub_url ||= official
      ? `https://hub.docker.com/_/${encodePackageId(rawId)}`
      : `https://hub.docker.com/r/${encoded}`
    const data = await http.getJson(
      `https://hub.docker.com/v2/repositories/${encoded}`,
      repositorySchema
    )
    if (!data) return p
    mergeDate(p, 'created_at', data.date_registered)
    mergeDate(p, 'updated_at', data.last_updated)
    if (data.last_updated)
      p.dockerhub_latest_release_published_at = data.last_updated
    if (data.star_count !== undefined) {
      // Docker Hub stars add to GitHub stars; replace the previous contribution.
      const metadata = p.metadata!
      p.star_count =
        (p.star_count ?? 0) -
        (metadata.dockerhub_star_contribution ?? 0) +
        data.star_count
      p.dockerhub_stars = data.star_count
      metadata.dockerhub_star_contribution = data.star_count
    }
    if (data.pull_count !== undefined) {
      p.dockerhub_pulls = data.pull_count
      const months = monthsForRate(data.date_registered ?? p.created_at, now)
      if (months) monthly(p, 'dockerhub', Math.floor(data.pull_count / months))
    }
    return p
  }
}
