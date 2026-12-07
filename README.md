# Best-of update action

A GitHub Action that turns a `projects.yaml` file into a ranked
[best-of list](https://github.com/best-of-lists): a categorized Markdown list,
a "latest changes" digest, and dated CSV history.

Each project gets metadata from GitHub, npm, PyPI and Docker Hub. npm and PyPI
packages are found automatically from the repository's root `package.json` or
`pyproject.toml`. Projects are then scored with **project rank** and filtered
by the thresholds you configure.

Inspired by [best-of-generator](https://github.com/best-of-lists/best-of-generator)
and the original [best-of-update-action](https://github.com/best-of-lists/best-of-update-action).

## Usage

```yaml
name: Update best-of list
on:
  workflow_dispatch:
  schedule:
    - cron: '0 6 * * 1'
permissions:
  contents: write
jobs:
  update:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: tolkonepiu/best-of-update-action@v4
      - run: |
          git config user.name github-actions
          git config user.email github-actions@github.com
          git add -A
          git diff --cached --quiet || { git commit -m "Update best-of list" && git push; }
```

The action only generates files. Commit them, open a pull request or upload
an artifact in your own steps.

### Inputs

| Input           | Default               | Description                               |
| --------------- | --------------------- | ----------------------------------------- |
| `github_key`    | `${{ github.token }}` | GitHub token (required for metadata)      |
| `projects_file` | `projects.yaml`       | Path to the projects file, from repo root |

### Outputs

| Output          | Description                                          |
| --------------- | ---------------------------------------------------- |
| `output_file`   | Generated list, `README.md` by default               |
| `updates_file`  | `latest-changes.md`, next to the list                |
| `history_file`  | Today's CSV snapshot; empty when history is disabled |
| `project_count` | Number of projects shown in the list                 |

With history enabled, each run writes `history/YYYY-MM-DD_projects.csv` and
`history/YYYY-MM-DD_changes.md`. The most recent earlier snapshot is used to
find added projects and rank changes.

## Projects file

```yaml
configuration:
  min_stars: 100
  allowed_licenses: [MIT, Apache-2.0]
  markdown_header_file: config/header.md
categories:
  - category: tools
    title: Tools
labels:
  - label: typescript
    name: TypeScript
projects:
  - github_id: owner/repository
    name: Example # optional, defaults to github_id
    category: tools # optional, defaults to "others"
    labels: [typescript]
    description: A useful project # optional, defaults to the GitHub description
```

- `github_id` (`owner/repo`) is the only required field. It must be unique.
- To group projects, add `group: true` and a `group_id` to one entry. Then
  either set the same `group_id` on the children or nest them under its
  `projects` key.
- `resource: true` shows the entry as a 🔗 link with rank 0. Filters still
  apply. `monorepo: true` lowers the activity and community parts of the score
  for repositories that hold a larger product.
- `license_scope` and `license_note` add text to the license badge.
- Custom data goes under `metadata`. Unknown keys are rejected.

### Configuration

| Option                                                                   | Default                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------- |
| `min_projectrank` / `min_stars` / `min_description_length`               | `12` / `100` / `10`                                |
| `require_license`                                                        | `true`                                             |
| `allowed_licenses`                                                       | 14 common open-source licenses; `[all]` allows any |
| `hide_archived`                                                          | `false`                                            |
| `project_new_months` / `project_inactive_months` / `project_dead_months` | `6` / `6` / `12` (`0` disables)                    |
| `sort_by`                                                                | `projectrank` or `star_count`                      |
| `max_trending_projects`                                                  | `5`                                                |
| `output_file`                                                            | `README.md`                                        |
| `projects_history_folder`                                                | `history` (`null` disables)                        |
| `markdown_header_file` / `markdown_footer_file`                          | not set                                            |
| `generate_toc` / `generate_legend` / `show_labels_in_legend`             | `true`                                             |
| `category_heading`                                                       | `simple` or `robust`                               |
| `hide_empty_categories`                                                  | `false`                                            |
| `max_description_length` / `ascii_description`                           | `55` / `true`                                      |
| `hide_project_license` / `hide_license_risk`                             | `false`                                            |
| `use_homepage`                                                           | `false`; link names to the website                 |
| `projectrank_*_weight`, `projectrank_*_cap`                              | see [Project rank](#project-rank)                  |

Projects that fail a filter stay in the CSV history and appear in a collapsed
"hidden projects" section, not in the main list or the changes digest.
Header and footer files can use the `{project_count}`, `{category_count}` and
`{stars_count}` placeholders.

## Project rank

Project rank sums five signals on a log scale. With `L(x) = ln(1 + x)` and
unknown metrics counted as zero:

```text
popularity  = L(stars) + 0.25·L(forks) + 0.25·L(watchers)
adoption    = L(monthly registry downloads + dependent projects)
maintenance = min(3, 0.5·L(commits in last 90 days) + 0.25·L(closed issues))
community   = min(2, 0.5·L(contributors))
quality     = number of bonuses below (0–8)

score       = 0.645 · (2·popularity + adoption + maintenance + community + 0.75·quality)
projectrank = round(score)
```

Quality bonuses, one point each:

- homepage other than the GitHub repository
- recognized SPDX license
- permissive license
- more than one release
- latest stable release tag uses semantic versioning
- stable release in the last 6 months
- commit in the last 3 months
- project is at least 6 months old

Registry downloads add up npm, PyPI and Docker Hub. If a project has no
registry data, adoption falls back to `0.5·L(monthly GitHub release downloads)`.

If GitHub refuses to list contributors because the history or list is too
large, the list shows `👨‍💻 Over limit` rather than a count and awards the
configured maximum community score (except for monorepos). When CSV history
is enabled, the action records when it saw the refusal and skips the
contributor-list request for 30 days. It does not sample commits to estimate
a count.

A group's children are added to the group before it is scored.

Every weight and both caps can be changed with `projectrank_popularity_weight`,
`projectrank_adoption_weight`, `projectrank_maintenance_weight`,
`projectrank_community_weight`, `projectrank_quality_weight`,
`projectrank_maintenance_cap` and `projectrank_community_cap`.

Medals 🥇🥈🥉 mark the top 10%, the next 30% and the rest of each category.
Categories with fewer than ten ranked projects use percentiles of the whole
list. The formula is in [`src/ranking/projectrank.ts`](src/ranking/projectrank.ts).

## License

[MIT](LICENSE)
