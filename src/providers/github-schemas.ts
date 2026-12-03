import { z } from 'zod'
import { integer, timestamp } from '../schemas/scalars.ts'

const pageInfo = z.object({ hasNextPage: z.boolean() })
const assetSchema = z.object({ downloadCount: integer.nullish() })
export const releaseSchema = z.object({
  publishedAt: timestamp.nullish(),
  tagName: z.string().nullish(),
  isDraft: z.boolean().optional(),
  isPrerelease: z.boolean().optional(),
  releaseAssets: z
    .object({
      nodes: z.array(assetSchema.nullable()).nullable(),
      pageInfo: pageInfo.optional()
    })
    .nullish()
})
const countConnection = z.object({ totalCount: integer })
const commitSchema = z.object({
  committedDate: timestamp.nullish(),
  history: countConnection,
  recent: countConnection
})
const repositorySchema = z.object({
  name: z.string().nullish(),
  nameWithOwner: z.string().nullish(),
  description: z.string().nullable(),
  homepageUrl: z.string().nullable(),
  createdAt: timestamp,
  pushedAt: timestamp.nullish(),
  isArchived: z.boolean().optional(),
  licenseInfo: z.object({ spdxId: z.string().nullable() }).nullable(),
  stargazers: countConnection,
  forks: countConnection,
  watchers: countConnection,
  openIssues: countConnection,
  closedIssues: countConnection,
  pullRequests: countConnection,
  defaultBranchRef: z.object({ target: commitSchema.nullable() }).nullable(),
  releases: z.object({
    totalCount: integer,
    nodes: z.array(releaseSchema.nullable()).nullable(),
    pageInfo: pageInfo.optional()
  })
})
export const graphqlSchema = z.object({
  data: z.object({ repository: repositorySchema }),
  errors: z.array(z.unknown()).max(0).optional()
})
export const coreGraphqlSchema = graphqlSchema.extend({
  data: z.object({
    repository: repositorySchema
      .omit({ defaultBranchRef: true, releases: true })
      .extend({
        defaultBranchRef: z
          .object({
            target: z.object({ committedDate: timestamp.nullable() }).nullable()
          })
          .nullable(),
        releases: countConnection
      })
  })
})
const graphqlErrorsSchema = z.object({
  errors: z
    .array(
      z.object({ type: z.string().optional(), message: z.string().optional() })
    )
    .nonempty()
})
export const graphqlExceptionSchema = z.object({
  response: z.object({ data: z.unknown() })
})
export const repositoryNotFoundSchema = z.object({
  data: z.object({ repository: z.null() }),
  errors: z.tuple([
    z.object({
      type: z.literal('NOT_FOUND'),
      path: z.tuple([z.literal('repository')]).optional()
    })
  ])
})

export function hasResourceFault(raw: unknown): boolean {
  const parsed = graphqlErrorsSchema.safeParse(raw)
  return (
    parsed.success &&
    parsed.data.errors.every((error) => {
      if (error.type)
        return (
          error.type === 'MAX_NODE_LIMIT_EXCEEDED' ||
          error.type === 'RESOURCE_LIMITS_EXCEEDED'
        )
      return (
        error.message
          ?.trim()
          .replace(/\s+/g, ' ')
          .replace(/[.!]$/, '')
          .toLowerCase() === 'resource limits for this query exceeded'
      )
    })
  )
}
export const restRepositorySchema = z.object({
  name: z.string().nullish(),
  full_name: z.string().nullish(),
  description: z.string().nullish(),
  homepage: z.string().nullish(),
  created_at: timestamp,
  pushed_at: timestamp.nullish(),
  archived: z.boolean().optional(),
  license: z.object({ spdx_id: z.string().nullish() }).nullish(),
  stargazers_count: integer,
  forks_count: integer,
  subscribers_count: integer
})
export const restReleasesSchema = z.array(
  z
    .object({
      published_at: timestamp.nullish(),
      tag_name: z.string().nullish(),
      draft: z.boolean().optional(),
      prerelease: z.boolean().optional(),
      assets: z
        .array(z.object({ download_count: integer.nullish() }).nullable())
        .nullish()
    })
    .nullable()
)
export const commitsSchema = z.array(
  z.object({
    commit: z
      .object({ committer: z.object({ date: timestamp.nullish() }).nullish() })
      .optional()
  })
)
export const contributorsSchema = z.array(z.object({}))
export const licenseSchema = z.object({ html_url: z.string().nullish() })
export const errorStatusSchema = z.object({ status: z.number().optional() })
export const serverResponseErrorSchema = z
  .object({
    status: integer.min(500).max(599),
    response: z.object({ status: integer.min(500).max(599) })
  })
  .refine((error) => error.status === error.response.status)
export const restRepositoryNotFoundSchema = z.object({
  status: z.literal(404),
  response: z.object({
    status: z.literal(404),
    data: z.object({
      message: z.literal('Not Found'),
      errors: z.array(z.unknown()).max(0).optional()
    })
  })
})
export const repositoryBlockedSchema = z.object({
  status: z.literal(451),
  response: z.object({
    status: z.literal(451),
    data: z.object({
      message: z.literal('Repository access blocked'),
      block: z.object({
        reason: z
          .string()
          .default('legal')
          .transform((reason) =>
            reason === 'dmca' || reason === 'tos' || reason === 'legal'
              ? reason
              : 'other'
          )
      }),
      errors: z.array(z.unknown()).max(0).optional()
    })
  })
})

export type ReleaseDto = z.infer<typeof releaseSchema>
export interface RepositoryDto {
  name?: string | null
  nameWithOwner?: string | null
  description?: string | null
  homepage?: string | null
  createdAt: string
  pushedAt?: string | null
  archived?: boolean
  license?: string | null
  licenseUrl?: string
  stars: number
  forks: number
  watchers: number
  openIssues?: number
  closedIssues?: number
  pullRequests?: number
  contributors?: number
  commit?: { total: number; recent: number; date?: string | null } | null
  releases: {
    totalCount?: number
    nodes: (ReleaseDto | null)[] | null
    hasNextPage: boolean
  }
}

export function normalizeGraphql(
  dto: z.infer<typeof graphqlSchema>
): RepositoryDto {
  const r = dto.data.repository
  const commit = r.defaultBranchRef?.target
  return {
    name: r.name,
    nameWithOwner: r.nameWithOwner,
    description: r.description,
    homepage: r.homepageUrl,
    createdAt: r.createdAt,
    pushedAt: r.pushedAt,
    archived: r.isArchived,
    license: r.licenseInfo?.spdxId,
    stars: r.stargazers.totalCount,
    forks: r.forks.totalCount,
    watchers: r.watchers.totalCount,
    openIssues: r.openIssues.totalCount,
    closedIssues: r.closedIssues.totalCount,
    pullRequests: r.pullRequests.totalCount,
    commit: commit
      ? {
          total: commit.history.totalCount,
          recent: commit.recent.totalCount,
          date: commit.committedDate
        }
      : null,
    releases: {
      totalCount: r.releases.totalCount,
      nodes: r.releases.nodes,
      hasNextPage: r.releases.pageInfo?.hasNextPage ?? false
    }
  }
}
