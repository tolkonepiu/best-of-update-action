# Best-of update action

A TypeScript GitHub Action for generating ranked project lists, recent updates,
and CSV history.

The composite action sets up Node 24, installs locked production dependencies
in `github.action_path`, and runs the TypeScript sources directly. Generation
targets the checked-out workspace; no committed `dist/` folder is required.
Dependency installation requires access to npm. Node 24 remains on `PATH` for
subsequent steps in the job.

Based on the [best-of-generator](https://github.com/best-of-lists/best-of-generator)
and [best-of-update-action](https://github.com/best-of-lists/best-of-update-action)
projects.

## Usage

```yaml
name: Update best-of list
on:
  workflow_dispatch:
  schedule:
    - cron: '0 6 * * 1'
permissions:
  contents: read
jobs:
  generate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: tolkonepiu/best-of-update-action@main # Pin a reviewed commit SHA.
        with:
          github_key: ${{ github.token }}
          projects_file: projects.yaml
      - uses: actions/upload-artifact@v7
        with:
          name: generated-list
          path: |
            README.md
            latest-changes.md
            history/
```

The action generates files only. It does **not** commit, push, create pull
requests, or publish releases. Add those steps separately, after generation
succeeds, with the permissions they require. Do not run untrusted pull-request
configuration with repository secrets through `pull_request_target`.

### Inputs

| Input | Default | Description |
|---|---|---|
| `github_key` | `${{ github.token }}` | Token for GitHub metadata |
| `projects_file` | `projects.yaml` | YAML path relative to the checkout root |

GitHub metadata collection requires a token.
Unavailable metrics remain unknown; authentication and rate-limit errors are
not treated as success.
Authenticated follow-up requests use GitHub's canonical repository name after
renames; HTTP redirects remain blocked.

### Outputs and generated files

| Output | Description |
|---|---|
| `output_file` | Main Markdown path; defaults to `README.md` |
| `updates_file` | `latest-changes.md`, next to the main Markdown file |
| `history_file` | Today's CSV path, or an empty string when history is disabled |
| `project_count` | Visible entries, including group headings and children |

By default, history contains `YYYY-MM-DD_projects.csv` and
`YYYY-MM-DD_changes.md`. The latest snapshot not later than the run date is used
for comparison. Repeated runs on the same UTC day replace that day's files;
older snapshots are not rewritten.
An entry is new only if its `github_id` matches neither `github_id` nor
`updated_github_id` in the previous snapshot (case-insensitive).
CSV rows without `github_id` are not supported.

CSV snapshots keep all processed entries with their `show` status for auditing.
Retired fields are not written to new snapshots. If an earlier snapshot has
retired columns, they are ignored when reading it for comparison.
Ordinary filtered entries appear in collapsed sections in the main Markdown,
but not in `latest-changes.md` or dated changes. Missing or GitHub-blocked
repositories are excluded from all Markdown. CSV files are machine data:
import text columns as text when opening them in spreadsheet software.

## Project configuration

```yaml
configuration:
  min_projectrank: 12
  min_stars: 100
  require_license: true
  allowed_licenses: [MIT, Apache-2.0]
  markdown_header_file: config/header.md
  markdown_footer_file: config/footer.md
categories:
  - category: tools
    title: Tools
labels:
  - label: typescript
    name: TypeScript
    description: Written in TypeScript
projects:
  - github_id: owner/repository
    name: Example # Optional display name; defaults to owner/repository.
    category: tools
    labels: [typescript]
    description: A useful project
    # Optional annotations about the repository's license:
    license_scope: root package only
    license_note: Bundled components may have separate terms
```

`projects` must be an array; an empty array is valid. Every entry requires a
`github_id` in `owner/repo` form, not a URL. GitHub IDs identify projects and
must be unique ignoring case. The optional `name` is a display label that
defaults to `github_id` when omitted or blank and need not be unique.
Category and label references must be declared.
Entries without a category belong to `others`.
Unknown project keys are rejected; place custom data inside `metadata`.

Groups use `group: true` and a `group_id`. Children are entries with the same
case-insensitive `group_id`, or nested `projects` entries.

### Options

Unknown configuration keys and invalid values are errors. See
[`src/config.ts`](src/config.ts) for configuration loading and defaults.

| Options | Defaults |
|---|---|
| `min_projectrank`, `min_stars`, `min_description_length` | 12, 100, 10 |
| `projectrank_popularity_weight`, `projectrank_adoption_weight` | 2, 1 |
| `projectrank_maintenance_weight`, `projectrank_community_weight`, `projectrank_quality_weight` | 1, 1, 0.75 |
| `projectrank_maintenance_cap`, `projectrank_community_cap` | 3, 2 |
| `require_license` | true |
| `use_homepage`, `hide_archived` | false, false |
| `project_inactive_months`, `project_dead_months`, `project_new_months` | 6, 12, 6 |
| `allowed_licenses` | Built-in list of 14 licenses; `[all]` allows any |
| `output_file`, `projects_history_folder` | `README.md`, `history`; null disables history |
| `sort_by`, `max_trending_projects` | `projectrank` (or `star_count`), 5 |
| `max_description_length`, `ascii_description` | 55, true |
| `generate_toc`, `generate_legend` | true |
| `category_heading`, `hide_empty_categories` | `simple` (or `robust`), false |
| `hide_project_license`, `hide_license_risk` | false |
| `show_labels_in_legend` | true |
| `markdown_header_file`, `markdown_footer_file` | Not set |

Zero month windows disable their age checks. Calculated ranks never fall below
zero. Filters apply equally to main entries, group
children, and recent changes. `show: true` does not bypass them. Resources have
rank zero and must also meet the configured filters.

Project names link to their GitHub repository by default. Set
`use_homepage: true` to prefer the URL in the repository's GitHub Website
field. If it is missing or invalid, the name still links to the repository.
A missing website does not make a project ineligible.

Set `hide_archived: true` to filter archived repositories, including group
children. Like other filtered entries, they remain in CSV history and collapsed
README sections (or the group's hidden-project count), but not in recent changes.
Repositories with an unknown archive status are not excluded by this option.

Header and footer files are trusted user Markdown. Supported placeholders:
`{project_count}`, `{category_count}`, and `{stars_count}`. Their content is not
automatically rewritten, including any shortened URLs you put there.

Paths are relative to the checkout root. Paths and symlinks must not escape
that root, and generated files must not overwrite input files or one another.

### Metadata and licensing

GitHub is the only supported source-control service. Package integrations cover
npm, PyPI, and Docker Hub.

Provider-specific `*_dependent_project_count` fields and the PyPI release
timestamp are manual-only metrics.

The `homepage`, `license`, and `license_url` fields come only from GitHub.
They are stored in CSV history when available, not accepted in project YAML.
An optional `description` in project YAML takes precedence over the GitHub
repository description. Blank values are treated as unset. If neither source
supplies a description, package registries do not fill it in.

License badges link to the license file URL reported by GitHub; without one,
the label is plain text. Labels use `Unlicensed`,
`Unknown`, or `Custom` for absent, unclear, or custom terms respectively.
SPDX identifiers and expressions retain their meaning:

- `AND` requires every branch to be allowed.
- `OR` requires at least one allowed branch.
- `WITH` requires explicit approval of the exception-bearing expression.

`NOASSERTION`, custom terms, and no detected license are distinct states.
Multiple license files do not establish an `AND` or `OR` relationship.
`license_scope` and `license_note` can annotate component-specific terms
without changing the detected license. Vague names such as `GPL` or `BSD`
are not expanded into guessed versions.

`require_license: false` does not bypass an allowlist for a detected license.
`allowed_licenses: [all]` does not bypass `require_license`.

## Project rank

Project rank combines popularity, adoption, capped activity, and quality signals;
it is not a quality guarantee.
The calculation is implemented in [`src/projects.ts`](src/projects.ts).

Let `L(x) = ln(1 + x)`. Unknown and zero metrics contribute zero, without
penalties. Metrics remain fractional until the final rank:

```text
P = L(stars) + 0.25·L(forks) + 0.25·L(watchers)
A = L(registry_monthly_downloads + dependent_project_count)
M = min(3, 0.5·L(recent_commit_count) + 0.25·L(closed_issue_count))
C = min(2, 0.5·L(contributor_count))
score = 0.645 · (2·P + A + M + C + 0.75·B)
projectrank = round(score)
```

`B` is the sum of these quality bonuses (0–8 points):

| Condition | Points |
|---|---|
| A homepage different from `github_url` is present | +1 |
| The license is a recognized SPDX identifier or expression, not `NOASSERTION` or a custom URL | +1 |
| The license passes the built-in permissive-license check in [`src/licenses.ts`](src/licenses.ts) | +1 |
| More than one release | +1 |
| The latest stable release tag contains `major.minor.patch`, recognized by `semver.coerce` (including `agent-v2.4.366` and `pkg@1.2.3`) | +1 |
| The latest stable release was published less than 6 months ago | +1 |
| The default branch's `last_commit_pushed_at` is less than 3 months old | +1 |
| The project was created at least 6 months ago | +1 |

Registry downloads combine known npm, PyPI, and Docker Hub monthly sources,
without counting a provider twice. An explicit aggregate
`monthly_downloads` also contributes any amount not already attributed to a
source. GitHub downloads are excluded from registry adoption. If neither a
registry source nor a positive dependent count is known, adoption falls back to
`0.5·L(github_release_monthly)`. A known registry zero does not use this fallback.

GitHub monthly downloads sum asset downloads for non-draft releases published
within the last six calendar months (including prereleases), divided by the
months since the oldest qualifying release, clamped to 1–6 months. Releases
without assets do not establish a measured zero; no assets in the window means
unknown. `github_release_downloads` remains the lifetime total for display.
Package IDs are discovered automatically from root `package.json`
(`name`, unless `private: true`) and `pyproject.toml` (`project.name`, falling
back to `tool.poetry.name`). Only names verified against npm or PyPI are used
for statistics and saved to CSV; source YAML is unchanged. Discovery is
root-only: nested/monorepo packages and `setup.py` are not scanned or executed.
Since v4, remove `npm_id` and `pypi_id` from project YAML, including nested
entries: these keys are rejected. Existing CSV history retains package IDs.
Registry requests are serialized per origin, including retries. PyPI Stats
attempts are spaced at least 1.1 seconds apart; retries honor applicable server
cooldowns with exponential backoff. Exhausted retries or cooldowns beyond one
minute still fail the run rather than publishing missing metrics as zero.

Set `monorepo: true` on entries whose repository metrics describe a larger
parent product: maintenance is additionally capped at 1.5 and community
contributes zero. The five `projectrank_*_weight` options and two
`projectrank_*_cap` options above accept nonnegative numbers, including zero.

Bonus age checks use UTC calendar-month differences, not fixed numbers of days;
future dates do not receive recency bonuses. A manually supplied `projectrank`
remains a floor for both rank and sorting score. Resources always have rank and
score zero. Group metrics and download sources are aggregated before ranking.

With `sort_by: projectrank`, sorting uses the full-precision `score`, not the
rounded rank. CSV history stores `score` with one decimal; displayed ranks,
`min_projectrank`, and rank-change history use the integer rank. Medals use the
90th/60th percentiles of scores within categories of at least ten ranked
non-resource entries; smaller categories use the scores of all ranked entries.

The default `min_projectrank` is now **12** (previously 10), to account for the
new formula's compressed low end. An explicitly configured threshold is unchanged.

## License

[MIT](LICENSE).
