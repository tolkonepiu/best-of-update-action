import * as core from '@actions/core'
import { run } from './runner.ts'

export function errorDebug(error: unknown): string {
  const seen = new Set<Error>()
  const lines: string[] = []
  while (error instanceof Error && !seen.has(error) && seen.size < 5) {
    seen.add(error)
    const name = error.constructor.name.slice(0, 80)
    const code = (error as NodeJS.ErrnoException).code
    lines.push(
      `${seen.size === 1 ? 'Error' : 'Caused by'}: ${name}${typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? ` (${code})` : ''}`
    )
    // Drop the whole message (including multiline JSON excerpts) before reading frames.
    const stack = error.stack ?? ''
    const heading = `${error.name}: ${error.message}`
    for (const frame of (stack.startsWith(heading)
      ? stack.slice(heading.length)
      : stack
    )
      .split('\n')
      .filter((line) => /^\s+at /.test(line))
      .slice(0, 8)) {
      const location = frame.match(
        /(?:file:\/\/\/|\/|node:)[^\s()?#]+:\d+:\d+(?=\)?$)/
      )?.[0]
      if (location) lines.push(`    at ${location.slice(0, 400)}`)
    }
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
    core.debug(errorDebug(error))
  }
}
