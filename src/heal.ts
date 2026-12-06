// Pure decision logic for the heal-zombie-cancels action.
//
// Background: `gt submit --stack` can fire two `pull_request.synchronize` webhooks per PR
// (git push + Graphite's REST follow-up). With `cancel-in-progress: true`, one of the two
// workflow runs at the same SHA gets killed within ~2s. Its cancelled checks can leave the
// PR red even though the sibling passed. This action deletes the cancelled duplicate so only
// the sibling's checks remain. A delete starts no new run, so unlike a rerun it can't join
// the PR's concurrency group and cancel the sibling.

import * as core from '@actions/core'
import * as github from '@actions/github'

export type WorkflowRunPayload = {
  id: number
  name: string
  path: string
  run_attempt: number
  conclusion: string | null
  event: string
  head_sha: string
  created_at: string
  updated_at: string
}

export type SiblingRun = {
  id: number
  path: string
  status: string | null
  conclusion: string | null
  created_at: string
}

export type HealOctokit = {
  listWorkflowRunsForRepo: (args: {
    owner: string
    repo: string
    head_sha: string
    per_page: number
  }) => Promise<{ data: { workflow_runs: SiblingRun[] } }>
  deleteWorkflowRun: (args: { owner: string; repo: string; run_id: number }) => Promise<unknown>
}

export type Logger = { info: (msg: string) => void }

export type HealOptions = {
  octokit: HealOctokit
  payload: WorkflowRunPayload
  owner: string
  repo: string
  dryRun?: boolean
  log?: Logger
}

export type HealDecision =
  | { decision: 'skip'; reason: string }
  | { decision: 'heal'; reason: string; runId: number; deleted: boolean }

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

export const heal = async (opts: HealOptions): Promise<HealDecision> => {
  const { octokit, payload: self, owner, repo, dryRun = false } = opts
  const log = opts.log ?? { info: () => {} }

  log.info('=== Zombie-cancel heal evaluating ===')
  log.info(`workflow         = ${self.name} (path=${self.path})`)
  log.info(`self.run_id      = ${self.id}`)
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

  const siblings = workflow_runs.filter((r) => r.id !== self.id && r.path === self.path)
  log.info(`Siblings with same workflow path (${self.path}): ${siblings.length}`)
  siblings.forEach((s) => {
    log.info(
      `  sibling run_id=${s.id} status=${s.status} ` +
        `conclusion=${s.conclusion ?? 'null'} created_at=${s.created_at}`,
    )
  })

  if (siblings.length === 0) {
    return skip(log, 'no sibling with same workflow path found at this SHA')
  }

  // Deleting erases the run's logs, so a run goes only when a live duplicate covers its SHA.
  const live = siblings.find((r) => r.conclusion !== 'cancelled')
  if (!live) {
    return skip(log, 'every run at this SHA is cancelled; a newer push superseded it')
  }

  const reason =
    `sibling run_id=${live.id} (status=${live.status}, conclusion=${live.conclusion ?? 'null'}) ` +
    `covers head_sha=${self.head_sha}. Deleting the cancelled duplicate.`
  log.info('Decision: HEAL.')
  log.info(`Reasoning: ${reason}`)

  if (dryRun) {
    log.info('dry-run=true; skipping deleteWorkflowRun.')
    return { decision: 'heal', reason, runId: self.id, deleted: false }
  }

  log.info(`Deleting run_id=${self.id}`)
  await octokit.deleteWorkflowRun({ owner, repo, run_id: self.id })
  log.info('Deleted. Its cancelled checks no longer count toward the PR status.')

  return { decision: 'heal', reason, runId: self.id, deleted: true }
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

    const rest = github.getOctokit(token).rest
    const octokit: HealOctokit = {
      listWorkflowRunsForRepo: (args) => rest.actions.listWorkflowRunsForRepo(args),
      deleteWorkflowRun: (args) => rest.actions.deleteWorkflowRun(args),
    }

    const result = await heal({
      octokit,
      payload,
      owner: github.context.repo.owner,
      repo: github.context.repo.repo,
      dryRun,
      log: { info: (msg) => core.info(msg) },
    })

    core.setOutput('decision', result.decision)
    core.setOutput('reason', result.reason)
    if (result.decision === 'heal') {
      core.setOutput('deleted_run_id', String(result.runId))
      core.setOutput('deleted', String(result.deleted))
    }
  } catch (err) {
    core.setFailed(err instanceof Error ? err.message : String(err))
  }
}
