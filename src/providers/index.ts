import { HttpClient, type Dependencies } from '../http.ts'
import { GitHubProvider, githubDefinition } from './github.ts'
import { npmDefinition } from './npm.ts'
import { pypiDefinition } from './pypi.ts'
import { cargoDefinition } from './cargo.ts'
import { condaDefinition } from './conda.ts'
import { dockerhubDefinition } from './dockerhub.ts'
import { greasyForkDefinition } from './greasy-fork.ts'
import { mavenDefinition } from './maven.ts'
import { goDefinition } from './go.ts'
import type { ProviderContext, ProviderDefinitions } from './types.ts'

export const providerDefinitions = [
  githubDefinition,
  npmDefinition,
  pypiDefinition,
  cargoDefinition,
  condaDefinition,
  dockerhubDefinition,
  greasyForkDefinition,
  mavenDefinition,
  goDefinition
] as const satisfies ProviderDefinitions

export function createProviderContext(
  token: string,
  deps: Dependencies = {},
  now: Date = new Date(),
  signal?: AbortSignal
): ProviderContext {
  signal ??= deps.signal
  deps = { ...deps, signal }
  return {
    now,
    http: new HttpClient(deps),
    github: new GitHubProvider(token, deps),
    warn: deps.warn,
    signal
  }
}
