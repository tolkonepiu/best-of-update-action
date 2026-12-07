import { z } from 'zod'
import { integer, timestamp } from '../../document/scalars.ts'

const countConnection = z.object({ totalCount: integer })
const fileObject = z
  .object({
    __typename: z.enum(['Blob', 'Tree', 'Commit', 'Tag']),
    text: z.string().nullish()
  })
  .nullish()
  .transform((value) =>
    value?.__typename === 'Blob' ? (value.text ?? undefined) : undefined
  )

export const coreQuery = `query($owner:String!,$repo:String!){
  repository(owner:$owner,name:$repo){
    id nameWithOwner description homepageUrl createdAt pushedAt isArchived
    packageJson:object(expression:"HEAD:package.json"){__typename ... on Blob{text}}
    pyprojectToml:object(expression:"HEAD:pyproject.toml"){__typename ... on Blob{text}}
    licenseInfo{spdxId}
    stargazers{totalCount} forks{totalCount} watchers{totalCount}
    openIssues:issues(states:OPEN){totalCount} closedIssues:issues(states:CLOSED){totalCount}
    pullRequests{totalCount}
    defaultBranchRef{target{... on Commit{committedDate}}}
    releases(first:1){totalCount}
  }
}`

export const coreGraphqlSchema = z.object({
  data: z.object({
    repository: z.object({
      id: z.string().trim().min(1),
      nameWithOwner: z.string().nullish(),
      description: z.string().nullable(),
      homepageUrl: z.string().nullable(),
      createdAt: timestamp,
      pushedAt: timestamp.nullish(),
      isArchived: z.boolean().optional(),
      packageJson: fileObject,
      pyprojectToml: fileObject,
      licenseInfo: z.object({ spdxId: z.string().nullable() }).nullable(),
      stargazers: countConnection,
      forks: countConnection,
      watchers: countConnection,
      openIssues: countConnection,
      closedIssues: countConnection,
      pullRequests: countConnection,
      defaultBranchRef: z
        .object({
          target: z.object({ committedDate: timestamp.nullable() }).nullable()
        })
        .nullable(),
      releases: countConnection
    })
  }),
  errors: z.array(z.unknown()).max(0).optional()
})

export type CoreRepository = z.infer<
  typeof coreGraphqlSchema
>['data']['repository']

export const repositoryNotFoundSchema = z.object({
  data: z.object({ repository: z.null() }),
  errors: z.tuple([
    z.object({
      type: z.literal('NOT_FOUND'),
      path: z.tuple([z.literal('repository')]).optional()
    })
  ])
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
export type Release = z.infer<typeof restReleasesSchema>[number]

export const commitsSchema = z.array(
  z.object({
    commit: z
      .object({ committer: z.object({ date: timestamp.nullish() }).nullish() })
      .optional()
  })
)
export const contributorsSchema = z.array(z.object({}))
export const licenseSchema = z.object({ html_url: z.string().nullish() })

// SDK errors carry the HTTP response when GitHub actually answered.
export const requestErrorSchema = z.object({
  status: z.number().optional(),
  response: z
    .object({
      status: z.number(),
      data: z.unknown(),
      headers: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
})

export const contributorsOverflowSchema = z.object({
  status: z.literal(403),
  response: z.object({
    status: z.literal(403),
    data: z.object({
      message: z.literal(
        'The history or contributor list is too large to list contributors for this repository via the API.'
      ),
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
