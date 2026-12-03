import { z } from 'zod'
import type { HttpClient } from '../http.ts'
import type { Project } from '../model.ts'
import {
  copyProject,
  mergeMetadata,
  monthly,
  monthsForRate
} from '../metadata.ts'
import { packageId } from './ids.ts'
import type { ProviderDefinition } from './types.ts'
import {
  metric,
  text,
  timestamp,
  nonEmptyStringSchema,
  nonNegativeNumberSchema,
  historyField
} from '../schemas/scalars.ts'
import { packageUrl } from './registry.ts'

function dockerhubFields(date: z.ZodType<string>, mode: 'input' | 'history') {
  const count = historyField(nonNegativeNumberSchema.optional(), mode, 'number')
  return {
    dockerhub_id: nonEmptyStringSchema.optional(),
    dockerhub_url: nonEmptyStringSchema.optional(),
    dockerhub_pulls: count,
    dockerhub_stars: count,
    dockerhub_latest_release_published_at: date.optional()
  }
}

export const dockerhubDefinition: ProviderDefinition<
  'dockerhub',
  ReturnType<typeof dockerhubFields>,
  true
> = {
  id: 'dockerhub',
  monthlyDownloads: true,
  fields: dockerhubFields,
  enrich: (project, { http, now }) => enrich(project, http, now),
  presentation: {
    displayOrder: 50,
    label: 'Docker Hub',
    showWhen: 'id',
    select: (p) => ({
      id: p.dockerhub_id,
      url: p.dockerhub_url,
      metrics: [
        { kind: 'number', icon: '📥', value: p.dockerhub_pulls },
        { kind: 'number', icon: '⭐', value: p.dockerhub_stars },
        { kind: 'date', value: p.dockerhub_latest_release_published_at }
      ]
    }),
    href: (id) =>
      packageUrl(id, (encoded) => `https://hub.docker.com/r/${encoded}`),
    install: (id) => `docker pull ${id}`
  }
}

const dockerSchema = z
  .object({
    name: z.string().optional(),
    description: text,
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

async function enrich(
  project: Project,
  http: HttpClient,
  now: Date
): Promise<Project> {
  const rawId = nonEmptyStringSchema.parse(project.dockerhub_id)
  const id = rawId.includes('/') ? rawId : `library/${rawId}`
  if (id.split('/').length !== 2) throw new Error('Invalid Docker Hub ID')
  const encoded = packageId(id, true)
  const p = copyProject(project)
  p.dockerhub_url ||= rawId.includes('/')
    ? `https://hub.docker.com/r/${encoded}`
    : `https://hub.docker.com/_/${packageId(rawId)}`
  const data = await http.getJson(
    `https://hub.docker.com/v2/repositories/${encoded}`,
    dockerSchema
  )
  if (data) merge(p, data, now)
  return p
}

function merge(
  p: Project,
  data: z.infer<typeof dockerSchema>,
  now: Date
): void {
  mergeMetadata(p, {
    ...data,
    updated_at: data.last_updated,
    created_at: data.date_registered
  })
  if (data.last_updated)
    p.dockerhub_latest_release_published_at = data.last_updated
  if (data.star_count !== undefined) {
    const metadata = (p.metadata ??= {})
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
}
