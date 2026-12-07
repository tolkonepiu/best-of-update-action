import { HttpClient, type Dependencies } from '../shared/http.ts'
import { DockerHubProvider } from './dockerhub.ts'
import { GitHubClient } from './github/client.ts'
import { GitHubProvider } from './github/provider.ts'
import { NpmProvider } from './npm.ts'
import type { ProviderContext } from './provider.ts'
import { PypiProvider } from './pypi.ts'
import type { Project } from '../model.ts'

export * from './provider.ts'
export {
  DockerHubProvider,
  GitHubClient,
  GitHubProvider,
  NpmProvider,
  PypiProvider
}

/** Collection and display order. GitHub runs first: it discovers package IDs. */
export const providers = [
  new GitHubProvider(),
  new PypiProvider(),
  new NpmProvider(),
  new DockerHubProvider()
] as const

export function createProviderContext(
  token: string,
  deps: Dependencies = {},
  now: Date = new Date(),
  signal: AbortSignal | undefined = deps.signal,
  previous: readonly Project[] = []
): ProviderContext {
  deps = { ...deps, signal }
  const http = new HttpClient(deps)
  return {
    now,
    http,
    github: new GitHubClient(token, deps, undefined, http, previous),
    signal
  }
}
