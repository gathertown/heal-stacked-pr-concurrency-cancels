<p align="center">
  <img src="heal-ci-icon.png" alt="Heal CI" width="200">
</p>

# Heal Stacked-PR Concurrency Cancels

Reruns the workflow run that `cancel-in-progress` cancelled when stacked-PR tools (notably [Graphite's `gt submit --stack`](https://graphite.com/)) deliver two webhooks per submit. The PR then shows the rerun's result instead of a cancelled check next to a passing one.

## The problem

A restack pushes every PR in a stack. CI for the replaced SHAs is wasted work, so we set `cancel-in-progress: true` and let a new push cancel the old run.

Some stacked-PR tools, notably Graphite's `gt submit --stack`, can cause GitHub to deliver two `pull_request.synchronize` webhooks for one push. [Graphite's own troubleshooting docs](https://graphite.com/docs/troubleshooting) explain why:

> _"Because `gt submit` both performs a `git push` and a GitHub API call, occasionally GitHub will pick up both as a synchronize event on the PR."_

Both runs land in the same concurrency group. One cancels the other within about 2 seconds.

The cancelled run stays attached to the PR. GitHub and Graphite can both show it as a cancelled check, and the PR looks red even though its twin at the same SHA passed.

## What this does

It runs on `workflow_run: completed` for the workflows you nominate. It reruns the cancelled run only when all of these hold:

- The run is cancelled, is the first attempt, and came from a `pull_request` event. The action re-reads the attempt before it reruns, since someone can rerun the run while the heal job waits for a runner.
- At least one other run of the same workflow (same `path`) exists at the same `head_sha`.
- The cancelled run has the strictly highest `run_number` of those runs.
- The PR head is still that SHA. `skip-stale-sha-check` turns this off.

If the cancelled run has a lower `run_number` than a sibling, the sibling is the one both UIs show, and the action leaves it alone. If the PR head has moved, the run was superseded on purpose, and a rerun would cancel the new SHA's runs.

## Why rerun and not delete

The rerun cancels the twin, on purpose. A rerun joins the PR's concurrency group and the twin loses. That leaves one run going in the highest check suite and with the highest run number, and that run is the one the UIs render.

**How GitHub picks.** The checks UI renders the run with the highest `check_suite_id`. [PR #1](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/1) has the evidence.

**How Graphite picks.** Graphite support confirmed in December 2026 (ticket T-N21156) that when a workflow has more than one run at the same SHA, Graphite keeps the run with the highest `run_number` and ignores the others. A rerun keeps its run number and check suite. Once the rerun completes, Graphite shows the latest attempt.

**Why deleting can't work in Graphite.** GitHub sends no event when a run is deleted. Graphite keeps showing the deleted run as cancelled, with a link that 404s. Rerunning the passing twin and posting a same-named commit status didn't clear it either. Example: [gathertown/gather-town-v2#25748](https://github.com/gathertown/gather-town-v2/pull/25748), where a deleted cancelled run was still shown as cancelled. Graphite support recommended going back to reruns.

**Which field to compare.** In gather-town-v2, Nov 20 to 25 2026, there were 87 groups of same-workflow runs at one SHA where a rerun happened. Highest `run_number` and highest `check_suite_id` picked the same run in every group. Highest `run_id` picked a different run twice. So the action compares `run_number`, which is what Graphite compares, and logs both numbers for every sibling so a mismatch shows up. From Nov 6 to Dec 5 v1.0.3 was in production and 70 reruns ended cancelled. Each had a newer push to the same PR, so they were superseded as intended.

**Tradeoffs.**

- The rerun restarts the work. For a 10+ minute test suite that costs a full run.
- Until the rerun finishes, the check reads cancelled in Graphite.

Don't switch to deleting again. v2 did, and it broke Graphite.

## Version history

| Version | Change                                                                                                                                                                                                                                                   |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1.0.0  | Reran the cancelled run when a sibling had a lower `run_id`.                                                                                                                                                                                             |
| v1.0.2  | Compared `check_suite_id` instead of `run_id`, because GitHub renders the highest suite ([#1](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/1)).                                                                                |
| v1.0.3  | Reran only the cancelled run with the highest `check_suite_id`, so three runs at one SHA no longer got several reruns that cancelled each other ([#2](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/2)).                        |
| v2.0.0  | Deleted the cancelled run instead of rerunning it ([#3](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/3)). The reasoning was wrong, since cancelling the twin is the intended effect, and Graphite never learns about a delete. |
| v3.0.0  | Reruns again, and picks the run by highest `run_number`, which is what Graphite compares ([#4](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/4)).                                                                               |
| v3.0.1  | Skips a run that someone reran while the heal job waited for a runner. Rerunning it again failed the job with "already running" ([#5](https://github.com/gathertown/heal-stacked-pr-concurrency-cancels/pull/5)).                                        |

## Setup

Healing only matters if you've already configured `cancel-in-progress` concurrency on your workflows. That's what produces the cancelled runs in the first place. Two steps:

### 1. Concurrency on your existing workflows

Add this to each workflow you nominate for healing. This is [Graphite's recommended snippet](https://graphite.com/docs/troubleshooting):

```yaml
concurrency:
  group: ${{ github.repository }}-${{ github.workflow }}-${{ github.ref }}-${{ github.ref == 'refs/heads/main' && github.sha || ''}}
  cancel-in-progress: true
```

The trailing `github.sha` on `main` keeps every push to main as its own group so back-to-back main builds don't cancel each other. On PRs the suffix collapses to empty, so all events for a given PR ref share one group and supersede correctly.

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
      pull-requests: read
    steps:
      - id: heal
        uses: gathertown/heal-stacked-pr-concurrency-cancels@v3
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          dry-run: false
      - name: Log decision # optional, for demo / debugging
        run: |
          echo "decision=${{ steps.heal.outputs.decision }}"
          echo "reason=${{ steps.heal.outputs.reason }}"
          echo "rerun_run_id=${{ steps.heal.outputs.rerun_run_id }}"
          echo "dispatched=${{ steps.heal.outputs.dispatched }}"
```

With those inputs, the action evaluates the cancelled run and emits one of:

```text
# When the cancelled run has the highest run_number at its SHA
decision=heal
reason=self.run_number=20 is the highest among 1 sibling(s) at head_sha=... PR #42 head is still that SHA. Rerunning self.
rerun_run_id=26204503356
dispatched=true

# When a sibling has a higher run_number
decision=skip
reason=self does not have the highest run_number (sibling run_id=26204503630 has 21, self has 20)
rerun_run_id=
dispatched=

# When no sibling exists at the SHA
decision=skip
reason=no sibling with same workflow path found at this SHA
rerun_run_id=
dispatched=
```

The action itself skips runs that didn't cancel, later attempts and non-PR events. The `if:` filter repeats those checks so the job doesn't spend a runner on them.

## Inputs

| Input                  | Default               | Description                                                                                                                 |
| ---------------------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `token`                | `${{ github.token }}` | Token with `actions: write` and `pull-requests: read`.                                                                      |
| `dry-run`              | `false`               | Log the decision without dispatching the rerun.                                                                             |
| `skip-stale-sha-check` | `false`               | Skip the check that the PR head is still the cancelled run's SHA. Only flip this if your concurrency keys aren't PR-scoped. |

## Outputs

| Output         | Description                                                                               |
| -------------- | ----------------------------------------------------------------------------------------- |
| `decision`     | `heal` or `skip`.                                                                         |
| `reason`       | Human-readable reason for the decision.                                                   |
| `rerun_run_id` | The run ID that was (or would have been) rerun. Only set when `decision=heal`.            |
| `dispatched`   | `true` if the rerun was dispatched, `false` under dry-run. Only set when `decision=heal`. |

## Required permissions

The calling job must declare:

```yaml
permissions:
  actions: write # to list and rerun workflow runs
  pull-requests: read # to check the PR head SHA
```

## Upgrading from v2

v2 deleted the cancelled run. v3 reruns it. Add `pull-requests: read` to `permissions:`. Read the `rerun_run_id` and `dispatched` outputs instead of `deleted_run_id` and `deleted`. `skip-stale-sha-check` is back as an input. Change `@v2` to `@v3`.

## License

MIT
