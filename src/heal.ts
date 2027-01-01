// Pure decision logic for the heal-zombie-cancels action.
//
// Reruns a cancelled first-attempt PR run when it has the strictly highest run_number among
// same-workflow runs at its SHA. Graphite keeps the run with the highest run_number, so the
// rerun is what it shows. See "Why rerun and not delete" in the README before changing this.

import * as core from '@actions/core'
import * as github from '@actions/github'

export type WorkflowRunPayload = {
  id: number
  run_number: number
  check_suite_id: number
  name: string
  path: string
  run_attempt: number
  conclusion: string | null
  event: string
  head_sha: string
  created_at: string
  updated_at: string
  pull_requests: Array<{ number: number }>
}

export type SiblingRun = {
  id: number
  run_number: number
  check_suite_id?: number
  path: string
  status: string | null
  conclusion: string | null
  run_attempt?: number
  created_at: string
}

export type HealOctokit = {
  listWorkflowRunsForRepo: (args: {
    owner: string
    repo: string
    head_sha: string
    per_page: number
  }) => Promise<{ data: { workflow_runs: SiblingRun[] } }>
  getPullRequest: (args: {
    owner: string
    repo: string
    pull_number: number
  }) => Promise<{ data: { head: { sha: string } } }>
  reRunWorkflow: (args: { owner: string; repo: string; run_id: number }) => Promise<unknown>
}

export type Logger = { info: (msg: string) => void }

export type HealOptions = {
  octokit: HealOctokit
  payload: WorkflowRunPayload
  owner: string
  repo: string
  dryRun?: boolean
  skipStaleShaCheck?: boolean
  log?: Logger
}

export type HealDecision =
  | { decision: 'skip'; reason: string }
  | { decision: 'heal'; reason: string; runId: number; dispatched: boolean }

const skip = (log: Logger, reason: string): HealDecision => {
  log.info('Decision: NO HEAL.')
  log.info(`Reasoning: ${reason}.`)
  return { decision: 'skip', reason }
}

// Only a cancelled first attempt of a PR run can be a duplicate-webhook zombie. A later
// attempt means someone reran it by hand.
const notAZombieReason = (self: WorkflowRunPayload): string | undefined => {
  if (self.conclusion !== 'cancelled') return `run concluded ${self.conclusion}, not cancelled`
  if (self.run_attempt !== 1) return `run is attempt ${self.run_attempt}, not the first`
  if (self.event !== 'pull_request') return `run was triggered by ${self.event}, not pull_request`
  return undefined
}

// GitHub refuses a rerun of a run that has an attempt going, with a 403 and this message.
const isAlreadyRunning = (err: unknown): boolean =>
  err instanceof Error && err.message.includes('This workflow is already running')

export const heal = async (opts: HealOptions): Promise<HealDecision> => {
  const { octokit, payload: self, owner, repo, dryRun = false, skipStaleShaCheck = false } = opts
  const log = opts.log ?? { info: () => {} }

  log.info('=== Zombie-cancel heal evaluating ===')
  log.info(`workflow         = ${self.name} (path=${self.path})`)
  log.info(`self.run_id      = ${self.id}`)
  log.info(`self.run_number  = ${self.run_number}`)
  log.info(`self.check_suite = ${self.check_suite_id}`)
  log.info(`self.run_attempt = ${self.run_attempt}`)
  log.info(`self.conclusion  = ${self.conclusion}`)
  log.info(`self.event       = ${self.event}`)
  log.info(`self.head_sha    = ${self.head_sha}`)
  log.info(`self.created_at  = ${self.created_at}`)
  log.info(`self.updated_at  = ${self.updated_at}`)

  const notAZombie = notAZombieReason(self)
  if (notAZombie) return skip(log, notAZombie)

  const {
    data: { workflow_runs },
  } = await octokit.listWorkflowRunsForRepo({
    owner,
    repo,
    head_sha: self.head_sha,
    per_page: 100,
  })
  log.info(`Found ${workflow_runs.length} workflow run(s) at head_sha=${self.head_sha}`)

  // The payload's run_attempt is from when the run finished. Someone can rerun it while this job
  // waits for a runner. A second rerun would then fail or start a third attempt.
  const currentAttempt =
    workflow_runs.find((r) => r.id === self.id)?.run_attempt ?? self.run_attempt
  if (currentAttempt !== self.run_attempt) {
    return skip(log, `run is now on attempt ${currentAttempt}, so someone already reran it`)
  }

  const siblings = workflow_runs.filter((r) => r.id !== self.id && r.path === self.path)
  log.info(`Siblings with same workflow path (${self.path}): ${siblings.length}`)
  siblings.forEach((s) => {
    log.info(
      `  sibling run_id=${s.id} run_number=${s.run_number} check_suite=${s.check_suite_id} ` +
        `status=${s.status} conclusion=${s.conclusion ?? 'null'} attempt=${s.run_attempt} ` +
        `created_at=${s.created_at}`,
    )
  })

  if (siblings.length === 0) {
    return skip(log, 'no sibling with same workflow path found at this SHA')
  }

  // A rerun joins the PR's concurrency group and cancels the twin, so only the highest
  // run_number (the one Graphite shows) may be rerun. Any other run would cancel the one shown.
  const higher = siblings.find((r) => r.run_number >= self.run_number)
  if (higher) {
    return skip(
      log,
      `self does not have the highest run_number (sibling run_id=${higher.id} has ${higher.run_number}, self has ${self.run_number})`,
    )
  }

  const pr = self.pull_requests[0]
  if (!pr) return skip(log, 'workflow_run payload has no associated PR')

  if (!skipStaleShaCheck) {
    const { data: currentPr } = await octokit.getPullRequest({
      owner,
      repo,
      pull_number: pr.number,
    })

    if (currentPr.head.sha !== self.head_sha) {
      return skip(
        log,
        `PR #${pr.number} head has advanced to ${currentPr.head.sha}; self.head_sha=${self.head_sha} is stale. ` +
          "Rerunning would enter the PR's concurrency group and cancel the current SHA's runs",
      )
    }
  }

  const reason =
    `self.run_number=${self.run_number} is the highest among ${siblings.length} sibling(s) ` +
    `at head_sha=${self.head_sha}. PR #${pr.number} head is still that SHA. Rerunning self.`
  log.info('Decision: HEAL.')
  log.info(`Reasoning: ${reason}`)

  if (dryRun) {
    log.info('dry-run=true; skipping reRunWorkflow dispatch.')
    return { decision: 'heal', reason, runId: self.id, dispatched: false }
  }

  log.info(`Dispatching rerun of run_id=${self.id}`)
  try {
    await octokit.reRunWorkflow({ owner, repo, run_id: self.id })
  } catch (err) {
    if (!isAlreadyRunning(err)) throw err
    return skip(log, `run_id=${self.id} started another attempt after the attempt check`)
  }
  log.info(`Rerun dispatched. Attempt 2 will run against head_sha=${self.head_sha}.`)

  return { decision: 'heal', reason, runId: self.id, dispatched: true }
}

// Action entrypoint: reads inputs from the GitHub Actions runtime, builds the
// HealOctokit wrapper around @actions/github's REST client, calls heal(), and
// writes the decision back as Action outputs.
export const runHealAction = async (): Promise<void> => {
  try {
    if (github.context.eventName !== 'workflow_run') {
      core.setFailed(
        `This action must be triggered by 'workflow_run', got '${github.context.eventName}'.`,
      )
      return
    }

    const payload = github.context.payload.workflow_run as WorkflowRunPayload | undefined
    if (!payload) {
      core.setFailed('Missing workflow_run payload.')
      return
    }

    const token = core.getInput('token', { required: true })
    const dryRun = core.getBooleanInput('dry-run')
    const skipStaleShaCheck = core.getBooleanInput('skip-stale-sha-check')

    const rest = github.getOctokit(token).rest
    const octokit: HealOctokit = {
      listWorkflowRunsForRepo: (args) => rest.actions.listWorkflowRunsForRepo(args),
      getPullRequest: (args) => rest.pulls.get(args),
      reRunWorkflow: (args) => rest.actions.reRunWorkflow(args),
    }

    const result = await heal({
      octokit,
      payload,
      owner: github.context.repo.owner,
      repo: github.context.repo.repo,
      dryRun,
      skipStaleShaCheck,
      log: { info: (msg) => core.info(msg) },
    })

    core.setOutput('decision', result.decision)
    core.setOutput('reason', result.reason)
    if (result.decision === 'heal') {
      core.setOutput('rerun_run_id', String(result.runId))
      core.setOutput('dispatched', String(result.dispatched))
    }
  } catch (err) {
    core.setFailed(err instanceof Error ? err.message : String(err))
  }
}
