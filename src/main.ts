import * as core from '@actions/core'
import { run } from './runner.ts'

/** Stack traces of an error and its causes, for the debug log. */
export function errorDetails(error: unknown): string {
  const lines: string[] = []
  for (let depth = 0; error instanceof Error && depth < 5; depth++) {
    lines.push(`${depth ? 'Caused by: ' : ''}${error.stack ?? error.message}`)
    error = error.cause
  }
  return lines.join('\n')
}

export async function main(): Promise<void> {
  try {
    const token = core.getInput('github_key')
    if (token) core.setSecret(token)
    const result = await run({
      workspace: process.env.GITHUB_WORKSPACE ?? process.cwd(),
      projectsFile: core.getInput('projects_file') || undefined,
      token,
      warn: core.warning
    })
    for (const [name, value] of Object.entries(result)) {
      core.setOutput(name, value)
    }
    core.info(
      `Generated ${result.output_file}: ${result.project_count} eligible projects`
    )
  } catch (error) {
    core.setFailed(error instanceof Error ? error.message : String(error))
    core.debug(errorDetails(error))
  }
}
