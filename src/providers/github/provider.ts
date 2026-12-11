import type { Project } from '../../model.ts'
import { githubIdSchema } from '../../document/scalars.ts'
import {
  Provider,
  type ProviderContext,
  type ProviderView
} from '../provider.ts'

export class GitHubProvider extends Provider {
  readonly id = 'github'
  readonly label = 'GitHub'
  override readonly showWhen = 'url'

  view(p: Project): ProviderView {
    const issues =
      p.open_issue_count && p.closed_issue_count
        ? p.open_issue_count + p.closed_issue_count
        : undefined
    return {
      id: p.github_id,
      url:
        (p.updated_github_id && this.href(p.updated_github_id)) || p.github_url,
      metrics: [
        p.metadata?.github_contributors_overflow
          ? { kind: 'text', value: '👨‍💻 A lot' }
          : { kind: 'number', icon: '👨‍💻', value: p.contributor_count },
        { kind: 'number', icon: '🔀', value: p.fork_count },
        { kind: 'number', icon: '📥', value: p.github_release_downloads },
        { kind: 'number', icon: '📦', value: p.github_dependent_project_count },
        {
          kind: 'number',
          icon: '📋',
          value: issues,
          suffix: issues
            ? ` - ${Math.floor((p.open_issue_count! / issues) * 100)}% open`
            : undefined
        },
        { kind: 'date', value: p.last_commit_pushed_at }
      ]
    }
  }

  href(id: string): string | undefined {
    const parsed = githubIdSchema.safeParse(id)
    return parsed.success ? `https://github.com/${parsed.data}` : undefined
  }

  enrich(project: Project, { github, now }: ProviderContext): Promise<Project> {
    return github.enrich(project, now)
  }
}
