<p align="center">
  <img src="heal-ci-icon.png" alt="Heal CI" width="200">
</p>

# Heal Stacked-PR Concurrency Cancels

Deletes workflow runs cancelled by `cancel-in-progress` when stacked-PR tools (notably [Graphite's `gt submit --stack`](https://graphite.com/)) deliver two webhooks per submit, so the PR shows only the surviving sibling's checks.

## The problem

Some stacked-PR tools, notably Graphite's `gt submit --stack`, can cause GitHub to deliver two `pull_request.synchronize` webhooks per PR. Per [Graphite's own troubleshooting docs](https://graphite.com/docs/troubleshooting): _"Because `gt submit` both performs a `git push` and a GitHub API call, occasionally GitHub will pick up both as a synchronize event on the PR."_ With `cancel-in-progress: true` on a PR-scoped concurrency group, the two resulting workflow runs race and one gets killed within ~2 seconds.

The cancelled run's checks stay attached to the PR. They can turn the PR's status rollup to FAILURE and show a red X even though the sibling run at the same SHA passed.

## What this does

Runs on `workflow_run: completed` for any workflow you nominate. When it sees a cancelled first-attempt PR run, it lists the runs of the same workflow at the same `head_sha`. If one of them is not cancelled, it deletes the cancelled run. Its checks go away with it, and the PR shows only the sibling's result.

It never deletes a run that is alone at its SHA. If every run at the SHA is cancelled, a newer push superseded them, and the action leaves them alone.

A delete starts no new run, so it can't join the PR's concurrency group and cancel the sibling the way a rerun can. Deleting does erase the cancelled run's logs, which is fine for a duplicate that did no work.

## Setup

Healing only matters if you've already configured `cancel-in-progress` concurrency on your workflows — that's what produces the cancelled runs in the first place. Two steps:

### 1. Concurrency on your existing workflows

Add this to each workflow you want to heal. This is [Graphite's recommended snippet](https://graphite.com/docs/troubleshooting):

```yaml
concurrency:
  group: ${{ github.repository }}-${{ github.workflow }}-${{ github.ref }}-${{ github.ref == 'refs/heads/main' && github.sha || ''}}
  cancel-in-progress: true
```

The trailing `github.sha` on `main` keeps every push to main as its own group so back-to-back main builds don't cancel each other; on PRs the suffix collapses to empty so all events for a given PR ref share one group and supersede correctly.

### 2. The healing workflow

Then add a `workflow_run` listener that calls this action when one of your workflows finishes:

```yaml
# .github/workflows/heal-stacked-pr-concurrency-cancels.yml
name: Heal Stacked-PR Concurrency Cancels
on:
  workflow_run:
    workflows: [Lint, Test, Build] # the workflows you want healed
    types: [completed]

jobs:
  heal: # whatever name you want
    if: >-
      github.event.workflow_run.conclusion == 'cancelled'
      && github.event.workflow_run.run_attempt == 1
      && github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    permissions: # these permissions are required for the action to work
      actions: write
    steps:
      - id: heal
        uses: gathertown/heal-stacked-pr-concurrency-cancels@v2
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          dry-run: false
      - name: Log decision # optional, for demo / debugging
        run: |
          echo "decision=${{ steps.heal.outputs.decision }}"
          echo "reason=${{ steps.heal.outputs.reason }}"
          echo "deleted_run_id=${{ steps.heal.outputs.deleted_run_id }}"
          echo "deleted=${{ steps.heal.outputs.deleted }}"
```

With those inputs, the action evaluates the cancelled run and emits one of:

```text
# When a sibling at the same head SHA is not cancelled
decision=heal
reason=sibling run_id=26204503118 (status=completed, conclusion=success) covers head_sha=... Deleting the cancelled duplicate.
deleted_run_id=26204503356
deleted=true

# When every run at the SHA is cancelled
decision=skip
reason=every run at this SHA is cancelled; a newer push superseded it
deleted_run_id=
deleted=

# When no sibling exists at the SHA
decision=skip
reason=no sibling with same workflow path found at this SHA
deleted_run_id=
deleted=
```

The action itself skips runs that didn't cancel, later attempts and non-PR events. The `if:` filter repeats those checks so the job doesn't spend a runner on them.

## Inputs

| Input     | Default               | Description                                |
| --------- | --------------------- | ------------------------------------------ |
| `token`   | `${{ github.token }}` | Token with `actions: write`.               |
| `dry-run` | `false`               | Log the decision without deleting the run. |

## Outputs

| Output           | Description                                                                          |
| ---------------- | ------------------------------------------------------------------------------------ |
| `decision`       | `heal` or `skip`.                                                                    |
| `reason`         | Human-readable reason for the decision.                                              |
| `deleted_run_id` | The run ID that was (or would have been) deleted. Only set when `decision=heal`.     |
| `deleted`        | `true` if the run was deleted, `false` under dry-run. Only set when `decision=heal`. |

## Required permissions

The calling job must declare:

```yaml
permissions:
  actions: write # to list and delete workflow runs
```

## Upgrading from v1

v1 reran the cancelled run. v2 deletes it instead. Drop `skip-stale-sha-check` from `with:` and `pull-requests: read` from `permissions:`, and read the `deleted_run_id` and `deleted` outputs instead of `rerun_run_id` and `dispatched`.

## License

MIT
