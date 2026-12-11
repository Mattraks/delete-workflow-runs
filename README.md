# Delete Workflow Runs v2.1.1

A GitHub Action to delete workflow runs in a repository. This Action uses JavaScript and interacts with the GitHub API to manage workflow runs efficiently.

## Features

- Deletes workflow runs based on retention period and minimum runs to keep.
- **New:** Supports "daily retention" keep a minimum number of runs per day (`use_daily_retention` input).
- Deletes orphan workflow runs (runs for deleted workflows).
- Supports filtering by workflow name, filename, state, or run conclusion.
- Includes a dry-run mode to simulate deletions without making changes.
- Skips runs linked to active branches (excluding the default branch) or open pull requests (optional).
- Reports `deleted_count`, `skipped_count`, `failed_count`, `workflow_failed_count`, and `retained_count` as outputs, plus a summary table in the job summary.
- Optimized to avoid uploading `node_modules` by bundling code with `@vercel/ncc`.

## Inputs (summary)

| Input | Default | Description |
|---|---|---|
| `token` | `${{github.token}}` | GitHub token used for authentication. Use `github.token` for the current repository or a PAT with `repo` scope for cross-repo access. Token must have appropriate permissions (see Permissions). |
| `repository` | `${{github.repository}}` | The target repository in `owner/repo` format. |
| `retain_days` | `30` | Number of days to retain workflow runs before deletion. |
| `keep_minimum_runs` | `6` | Minimum number of runs to keep per workflow (or per day if `use_daily_retention` is enabled). |
| `use_daily_retention` | `false` | If `true`, then `keep_minimum_runs` is enforced _per day_ (see Notes). |
| `delete_workflow_pattern` | (empty) | Target workflows by name or filename. Supports multiple filters separated by `\|`. Example: `build\|deploy` will match workflows with "build" OR "deploy" in name/filename. Omit to target all workflows. |
| `delete_workflow_by_state_pattern` | (empty) | Filter workflows by state (comma-separated): `active`, `deleted`, `disabled_fork`, `disabled_inactivity`, `disabled_manually`. Use `ALL` for all states. |
| `delete_run_by_conclusion_pattern` | (empty) | Filter runs by conclusion (comma-separated): `action_required`, `cancelled`, `failure`, `skipped`, `success`. Use `ALL` for all conclusions. |
| `dry_run` | `false` | If `true`, simulate deletions and only log actions without performing them. |
| `check_branch_existence` | `false` | If `true`, skip deletion for runs linked to an existing branch. Note: the default branch (e.g., `main`) is excluded from this check, so its runs can still be deleted. |
| `check_pullrequest_exist` | `false` | If `true`, skip deletion for runs linked to an open pull request. |
| `baseUrl` | `GitHub API base` | Optional GitHub Enterprise API base URL (e.g. `https://github.mycompany.com/api/v3`). Set when using GitHub Enterprise / GHES. |

**New inputs in v2.1.0:**
- `use_daily_retention`: Keep minimum runs per day.
- Improved `delete_workflow_pattern` matching (supports name or filename).

**New in v2.1.1:**
- Action outputs (`deleted_count`, `skipped_count`, `failed_count`, `workflow_failed_count`, `retained_count`) and a Job Summary table.
- `check_pullrequest_exist` now protects only runs linked to **open** pull requests; runs linked to closed/merged pull requests are eligible for deletion again. If a pull request state cannot be fetched, its runs are conservatively kept.
- `check_branch_existence` excludes the repository default branch from the check.
- Deletions and pull-request lookups run with bounded concurrency; a run that is already gone (404) counts as deleted.
- `retain_days` and `keep_minimum_runs` must be non-negative integers; invalid values fail the Action instead of silently misbehaving.
- Runs with missing or invalid `created_at` dates are retained rather than deleted on a guess.

Notes:
- Input names reflect the action's expected input keys. Do not change names in your workflow unless you have updated the Action code accordingly.
- If an input has a default value, it is optional in your workflow inputs.
- For delete_workflow_pattern you can provide multiple filters separated by the pipe character `|` (interpreted as logical OR). For more complex matching, combine with other inputs.

## Permissions

The token used must allow the Action to list and delete workflow runs. Recommended permission set for the GitHub App/Token used:
- actions: write
- contents: read (required when `check_branch_existence: true`, to list branches and read the default branch)
- pull-requests: read (required when `check_pullrequest_exist: true`, to check whether linked pull requests are open)

Using `${{ github.token }}` in workflows is recommended for the current repository. For cross-repository operations or if you need broader scope, use a Personal Access Token (PAT) with `repo` scope and appropriate permissions.

## Outputs

| Output | Description |
|---|---|
| `deleted_count` | Number of workflow runs actually deleted (stays `0` in dry-run mode) |
| `skipped_count` | Number of runs skipped in dry-run mode (simulated deletions) |
| `failed_count` | Number of workflow runs that failed to delete |
| `workflow_failed_count` | Number of workflows that failed to process (not included in `failed_count`) |
| `retained_count` | Number of runs retained by the retention policy (regular workflows only; orphan runs are never retained) |

Example — fail a downstream step when cleanup had failures:

```yaml
- id: cleanup
  uses: Mattraks/delete-workflow-runs@v2
  with:
    retain_days: 30
    keep_minimum_runs: 6
- if: steps.cleanup.outputs.failed_count != '0' || steps.cleanup.outputs.workflow_failed_count != '0'
  run: echo "Cleanup failures: runs=${{ steps.cleanup.outputs.failed_count }}, workflows=${{ steps.cleanup.outputs.workflow_failed_count }}"
```

## Setup

To use this Action in your workflows:

- Reference a released tag, the major tag, or a specific commit SHA, for example:
  - uses: Mattraks/delete-workflow-runs@v2
  - uses: Mattraks/delete-workflow-runs@v2.1.1
  - uses: Mattraks/delete-workflow-runs@\<full-sha>
- Ensure the workflow grants the Action the permissions it needs (`actions: write`; plus `contents: read` when `check_branch_existence: true` and `pull-requests: read` when `check_pullrequest_exist: true`).
- Provide a token via the `token` input. For operations on repositories other than the workflow repository or for private repositories, use a PAT with `repo` scope (store it in GitHub Secrets).
- Configure inputs (retain_days, keep_minimum_runs, delete_workflow_pattern, etc.) per your policy. See the Examples section below for typical workflows (scheduled, manual, matrix).
- For GitHub Enterprise Server, set `baseUrl` to your API base (e.g. `https://github.mycompany.com/api/v3`).

## Examples

### Scheduled Workflow (monthly)

Run monthly to delete old workflow runs:

```yaml
name: Delete old workflow runs
on:
  schedule:
    - cron: "0 0 1 * *" # Monthly at 00:00 on the 1st
jobs:
  delete-runs:
    runs-on: ubuntu-latest
    permissions:
      actions: write
      contents: read
    steps:
      - name: Delete workflow runs
        uses: Mattraks/delete-workflow-runs@v2
        with:
          token: ${{ github.token }}
          repository: ${{ github.repository }}
          retain_days: 30
          keep_minimum_runs: 6
```

### Manual Workflow (workflow_dispatch)

Trigger manually with customizable inputs:

```yaml
name: Delete old workflow runs
on:
  workflow_dispatch:
    inputs:
      days:
        description: "Days to retain runs"
        default: "30"
      minimum_runs:
        description: "Minimum runs to keep"
        default: "6"
      use_daily_retention:
        description: "Enable daily retention (keep minimum runs per day instead of overall)"
        default: "false"
        type: choice
        options:
          - "false"
          - "true"
      delete_workflow_pattern:
        description: "Workflow name or filename (omit for all). Use `|` to separate multiple filters (e.g. 'build|deploy')."
      delete_workflow_by_state_pattern:
        description: "Workflow state: active, deleted, disabled_fork, disabled_inactivity, disabled_manually"
        default: "ALL"
        type: choice
        options:
          - "ALL"
          - active
          - deleted
          - disabled_inactivity
          - disabled_manually
      delete_run_by_conclusion_pattern:
        description: "Run conclusion: action_required, cancelled, failure, skipped, success"
        default: "ALL"
        type: choice
        options:
          - "ALL"
          - "Unsuccessful: action_required,cancelled,failure,skipped"
          - action_required
          - cancelled
          - failure
          - skipped
          - success
      dry_run:
        description: "Simulate deletions"
        default: "false"
        type: choice
        options:
          - "false"
          - "true"
jobs:
  delete-runs:
    runs-on: ubuntu-latest
    permissions:
      actions: write
      contents: read
    steps:
      - name: Delete workflow runs
        uses: Mattraks/delete-workflow-runs@v2
        with:
          token: ${{ github.token }}
          repository: ${{ github.repository }}
          retain_days: ${{ github.event.inputs.days }}
          keep_minimum_runs: ${{ github.event.inputs.minimum_runs }}
          use_daily_retention: ${{ github.event.inputs.use_daily_retention }}
          delete_workflow_pattern: ${{ github.event.inputs.delete_workflow_pattern }}
          delete_workflow_by_state_pattern: ${{ github.event.inputs.delete_workflow_by_state_pattern }}
          delete_run_by_conclusion_pattern: >-
            ${{
              startsWith(github.event.inputs.delete_run_by_conclusion_pattern, 'Unsuccessful:') &&
              'action_required,cancelled,failure,skipped' ||
              github.event.inputs.delete_run_by_conclusion_pattern
            }}
          dry_run: ${{ github.event.inputs.dry_run }}
```

### Multiple repositories (matrix)

Run the Action for multiple repositories using a matrix job. Note: when operating on repositories other than the workflow repo, you must provide a PAT with `repo` scope (use a secret such as `secrets.PAT_TOKEN`).

```yaml
name: Delete old workflow runs across repos
on:
  workflow_dispatch:
    inputs:
      days:
        description: "Days to retain runs"
        default: "30"
      minimum_runs:
        description: "Minimum runs to keep"
        default: "6"
      use_daily_retention:
        description: "Enable daily retention (keep minimum runs per day instead of overall)"
        default: "false"
jobs:
  delete-multiple-repos:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        repository: [ "org/repo-one", "org/repo-two", "org/repo-three" ]
    permissions:
      actions: write
      contents: read
    steps:
      - name: Delete workflow runs in repository
        uses: Mattraks/delete-workflow-runs@v2
        with:
          token: ${{ secrets.PAT_TOKEN }} # PAT with repo scope required for cross-repo
          repository: ${{ matrix.repository }}
          retain_days: ${{ github.event.inputs.days }}
          keep_minimum_runs: ${{ github.event.inputs.minimum_runs }}
          # example: match workflows named 'build' OR 'deploy'
          delete_workflow_pattern: build|deploy
          use_daily_retention: ${{ github.event.inputs.use_daily_retention }}
          dry_run: "false"
```

### GitHub Enterprise / GHES

For GitHub Enterprise, specify the API base URL via `baseUrl`:

```yaml
jobs:
  delete-runs:
    runs-on: ubuntu-latest
    permissions:
      actions: write
      contents: read
    steps:
      - name: Delete old workflow runs
        uses: Mattraks/delete-workflow-runs@v2
        with:
          token: ${{ secrets.PAT_TOKEN }}
          baseUrl: https://github.mycompany.com/api/v3
          repository: mycompany/myrepo
          retain_days: 30
          keep_minimum_runs: 6
          use_daily_retention: "true"
```

## Development

To build the Action locally:

1. Install dependencies: `npm install` (local builds require Node.js >= 22.24.0, the lowest still-supported official LTS line (Node 22 "Jod"); Node 20 is end-of-life. The Action itself runs on Node 24 LTS)
2. Build the Action: `npm run build`
3. Commit the `dist/` folder to the repository (this includes the compiled bundle).
4. Keep `node_modules/` excluded by `.gitignore` to reduce repository size.

## Troubleshooting & Notes

- Use `dry_run: true` first to preview which runs would be deleted.
- Enumeration failures (listing workflows, branches, or runs) abort the Action before anything is deleted; a failure while processing a single workflow does not stop the remaining workflows.
- When filtering by workflow name/filename or conclusions, ensure your patterns match the targets you expect. Consider testing on a small repo first.
- The Action will not delete runs that are linked to open pull requests if `check_pullrequest_exist` is set to `true`.
- For `delete_workflow_pattern`, use `|` to supply multiple alternative patterns (logical OR). Example: `build|deploy` matches either "build" or "deploy".
- For `use_daily_retention: true`, runs older than `retain_days` are all deleted. Within the last `retain_days` days, the newest `keep_minimum_runs` runs per day are retained and any excess runs for that day are deleted.
- Orphan workflow runs (belonging to deleted workflows) are automatically identified and can be deleted.
- For cross-repository execution, ensure the token provided has necessary scopes (PAT with `repo` for private repos / cross-repo operations).

## License

This project is licensed under the [MIT License](LICENSE).