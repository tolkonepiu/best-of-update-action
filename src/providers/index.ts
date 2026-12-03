import { HttpClient, type Dependencies } from '../http.ts'
import { GitHubProvider, githubDefinition } from './github.ts'
import { NpmProvider, npmDefinition } from './npm.ts'
import { PyPIProvider, pypiDefinition } from './pypi.ts'
import { CargoProvider, cargoDefinition } from './cargo.ts'
import { CondaProvider, condaDefinition } from './conda.ts'
import { DockerHubProvider, dockerhubDefinition } from './dockerhub.ts'
import { GreasyForkProvider, greasyForkDefinition } from './greasy-fork.ts'
import { MavenProvider, mavenDefinition } from './maven.ts'
import { GoProvider, goDefinition } from './go.ts'
import type { MetadataProvider, ProviderDefinitions } from './types.ts'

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

export type { MetadataProvider, ProviderId } from './types.ts'
export {
  GitHubProvider,
  NpmProvider,
  PyPIProvider,
  CargoProvider,
  CondaProvider,
  DockerHubProvider,
  GreasyForkProvider,
  MavenProvider,
  GoProvider
}

export function createMetadataProviders(
  token: string,
  deps: Dependencies = {},
  registry: ProviderDefinitions = providerDefinitions
): readonly MetadataProvider[] {
  const http = new HttpClient(deps)
  return registry.map((definition) => definition.create({ http, token, deps }))
}
