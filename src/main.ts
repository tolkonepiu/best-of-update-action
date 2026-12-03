import * as core from '@actions/core'
import { run } from './runner.ts'

export async function main(): Promise<void> {
  try {
    const result = await run({
      workspace: process.env.GITHUB_WORKSPACE ?? process.cwd(),
      projectsFile: core.getInput('projects_file') || 'projects.yaml',
      token: core.getInput('github_key'),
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
  }
}
