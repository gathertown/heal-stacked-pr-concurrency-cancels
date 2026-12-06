import * as core from '@actions/core'
import * as github from '@actions/github'
import {
  heal,
  runHealAction,
  type HealOctokit,
  type SiblingRun,
  type WorkflowRunPayload,
} from './heal'

jest.mock('@actions/core', () => ({
  getInput: jest.fn(),
  getBooleanInput: jest.fn(),
  setOutput: jest.fn(),
  setFailed: jest.fn(),
  info: jest.fn(),
}))

jest.mock('@actions/github', () => ({
  context: { eventName: '', repo: { owner: '', repo: '' }, payload: {} },
  getOctokit: jest.fn(),
}))

const mockedCore = jest.mocked(core)
const mockedGithub = jest.mocked(github)

const makePayload = (overrides: Partial<WorkflowRunPayload> = {}): WorkflowRunPayload => {
  return {
    id: 200,
    name: 'Lint',
    path: '.github/workflows/lint.yml',
    run_attempt: 1,
    conclusion: 'cancelled',
    event: 'pull_request',
    head_sha: 'sha-current',
    created_at: '2026-04-28T00:00:00Z',
    updated_at: '2026-04-28T00:00:02Z',
    ...overrides,
  }
}

const makeSibling = (overrides: Partial<SiblingRun> = {}): SiblingRun => {
  return {
    id: 100,
    path: '.github/workflows/lint.yml',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-04-28T00:00:00Z',
    ...overrides,
  }
}

const makeOctokit = (workflowRuns: SiblingRun[]): jest.Mocked<HealOctokit> => {
  return {
    listWorkflowRunsForRepo: jest.fn().mockResolvedValue({ data: { workflow_runs: workflowRuns } }),
    deleteWorkflowRun: jest.fn().mockResolvedValue({}),
  }
}

const baseArgs = { owner: 'my-org', repo: 'my-repo' }

describe('heal', () => {
  it('deletes self when a sibling succeeded', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([{ ...payload, status: 'completed' }, makeSibling({ id: 100 })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result).toEqual(expect.objectContaining({ decision: 'heal', runId: 200, deleted: true }))
    expect(octokit.deleteWorkflowRun).toHaveBeenCalledWith({ ...baseArgs, run_id: 200 })
  })

  it('deletes self when the sibling is still in progress', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ id: 100, status: 'in_progress', conclusion: null })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('heal')
    expect(octokit.deleteWorkflowRun).toHaveBeenCalledWith({ ...baseArgs, run_id: 200 })
  })

  it('skips when every sibling is also cancelled', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ id: 100, conclusion: 'cancelled' })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(/every run at this SHA is cancelled/)
    expect(octokit.deleteWorkflowRun).not.toHaveBeenCalled()
  })

  it('skips when self is the only run at its SHA', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([{ ...payload, status: 'completed' }])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(/no sibling with same workflow path/)
    expect(octokit.deleteWorkflowRun).not.toHaveBeenCalled()
  })

  it('ignores siblings on a different workflow path', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ id: 100, path: '.github/workflows/other.yml' })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(octokit.deleteWorkflowRun).not.toHaveBeenCalled()
  })

  it('deletes nothing under dry-run', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ id: 100 })])

    const result = await heal({ ...baseArgs, octokit, payload, dryRun: true })

    expect(result).toEqual(expect.objectContaining({ decision: 'heal', deleted: false }))
    expect(octokit.deleteWorkflowRun).not.toHaveBeenCalled()
  })

  it.each([
    ['the run did not cancel', { conclusion: 'success' }, /not cancelled/],
    ['the run is a second attempt', { run_attempt: 2 }, /not the first/],
    ['a push triggered the run', { event: 'push' }, /not pull_request/],
  ])('skips without listing runs when %s', async (_label, overrides, reason) => {
    const payload = makePayload(overrides)
    const octokit = makeOctokit([makeSibling({ id: 100 })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(reason)
    expect(octokit.listWorkflowRunsForRepo).not.toHaveBeenCalled()
    expect(octokit.deleteWorkflowRun).not.toHaveBeenCalled()
  })
})

describe('runHealAction', () => {
  it('deletes a stacked-PR concurrency cancellation end-to-end', async () => {
    Object.assign(mockedGithub.context, {
      eventName: 'workflow_run',
      repo: { owner: 'my-org', repo: 'my-repo' },
      payload: { workflow_run: makePayload() },
    })
    const deleteWorkflowRun = jest.fn().mockResolvedValue({})
    mockedGithub.getOctokit.mockReturnValue({
      rest: {
        actions: {
          listWorkflowRunsForRepo: jest.fn().mockResolvedValue({
            data: { workflow_runs: [makeSibling({ id: 100 })] },
          }),
          deleteWorkflowRun,
        },
      },
    } as unknown as ReturnType<typeof github.getOctokit>)
    mockedCore.getInput.mockReturnValue('test-token')
    mockedCore.getBooleanInput.mockReturnValue(false)

    await runHealAction()

    expect(mockedCore.setOutput).toHaveBeenCalledWith('deleted_run_id', '200')
    expect(mockedCore.setOutput).toHaveBeenCalledWith('deleted', 'true')
    expect(deleteWorkflowRun).toHaveBeenCalledWith({
      owner: 'my-org',
      repo: 'my-repo',
      run_id: 200,
    })
    expect(mockedCore.setFailed).not.toHaveBeenCalled()
  })
})
