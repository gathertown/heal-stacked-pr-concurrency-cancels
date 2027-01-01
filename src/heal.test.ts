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
    run_number: 20,
    check_suite_id: 9000,
    name: 'Lint',
    path: '.github/workflows/lint.yml',
    run_attempt: 1,
    conclusion: 'cancelled',
    event: 'pull_request',
    head_sha: 'sha-current',
    created_at: '2026-04-28T00:00:00Z',
    updated_at: '2026-04-28T00:00:02Z',
    pull_requests: [{ number: 42 }],
    ...overrides,
  }
}

const makeSibling = (overrides: Partial<SiblingRun> = {}): SiblingRun => {
  return {
    id: 100,
    run_number: 10,
    check_suite_id: 8000,
    path: '.github/workflows/lint.yml',
    status: 'completed',
    conclusion: 'success',
    run_attempt: 1,
    created_at: '2026-04-28T00:00:00Z',
    ...overrides,
  }
}

const makeOctokit = (
  workflowRuns: SiblingRun[],
  overrides: Partial<HealOctokit> = {},
): jest.Mocked<HealOctokit> => {
  return {
    listWorkflowRunsForRepo: jest.fn().mockResolvedValue({ data: { workflow_runs: workflowRuns } }),
    getPullRequest: jest.fn().mockResolvedValue({ data: { head: { sha: 'sha-current' } } }),
    reRunWorkflow: jest.fn().mockResolvedValue({}),
    ...overrides,
  } as jest.Mocked<HealOctokit>
}

const baseArgs = { owner: 'my-org', repo: 'my-repo' }

describe('heal', () => {
  it('skips when no sibling exists', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([{ ...payload, status: 'completed' }])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(result.reason).toMatch(/no sibling with same workflow path/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when a sibling has a higher run_number', async () => {
    const payload = makePayload({ run_number: 10 })
    const octokit = makeOctokit([makeSibling({ run_number: 20 })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(result.reason).toMatch(/does not have the highest run_number/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when a sibling has the same run_number', async () => {
    const payload = makePayload({ run_number: 10 })
    const octokit = makeOctokit([makeSibling({ run_number: 10 })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when one sibling has a lower run_number and another a higher one', async () => {
    const payload = makePayload({ run_number: 15 })
    const octokit = makeOctokit([
      makeSibling({ id: 100, run_number: 10, conclusion: 'cancelled' }),
      makeSibling({ id: 300, run_number: 20 }),
    ])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(result.reason).toMatch(/does not have the highest run_number/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('heals when self has the higher run_number but the lower run_id (gather-town-v2#25748)', async () => {
    const payload = makePayload({ id: 100, run_number: 20 })
    const octokit = makeOctokit([
      makeSibling({ id: 200, run_number: 10, status: 'queued', conclusion: null }),
    ])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('heal')
    expect(octokit.reRunWorkflow).toHaveBeenCalledWith({ ...baseArgs, run_id: 100 })
  })

  it('heals when the sibling is in progress and self has the higher run_number', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ status: 'in_progress', conclusion: null })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('heal')
    expect(octokit.reRunWorkflow).toHaveBeenCalledWith({ ...baseArgs, run_id: 200 })
  })

  it('reruns only the cancelled run with the highest run_number among three at one SHA', async () => {
    const runs = [
      makeSibling({ id: 300, run_number: 30, conclusion: 'cancelled' }),
      makeSibling({ id: 200, run_number: 20, conclusion: 'cancelled' }),
      makeSibling({ id: 100, run_number: 10, conclusion: 'success' }),
    ]

    const results = await Promise.all(
      runs.map((run) => {
        const octokit = makeOctokit(runs)
        const payload = makePayload({ id: run.id, run_number: run.run_number })
        return heal({ ...baseArgs, octokit, payload }).then((result) => ({ result, octokit }))
      }),
    )

    expect(results.map(({ result }) => result.decision)).toEqual(['heal', 'skip', 'skip'])
    expect(results[0]?.octokit.reRunWorkflow).toHaveBeenCalledWith({ ...baseArgs, run_id: 300 })
    expect(results[1]?.octokit.reRunWorkflow).not.toHaveBeenCalled()
    expect(results[2]?.octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when payload has no PR', async () => {
    const payload = makePayload({ pull_requests: [] })
    const octokit = makeOctokit([makeSibling()])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(result.reason).toMatch(/no associated PR/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when the PR head has moved past self.head_sha', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()], {
      getPullRequest: jest.fn().mockResolvedValue({ data: { head: { sha: 'sha-newer' } } }),
    })

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(result.reason).toMatch(/has advanced/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('heals when self has the highest run_number and the PR head still matches', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result).toEqual(
      expect.objectContaining({ decision: 'heal', runId: 200, dispatched: true }),
    )
    expect(octokit.reRunWorkflow).toHaveBeenCalledWith({ ...baseArgs, run_id: 200 })
  })

  it('does not dispatch when dryRun=true', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()])

    const result = await heal({ ...baseArgs, octokit, payload, dryRun: true })

    expect(result).toEqual(expect.objectContaining({ decision: 'heal', dispatched: false }))
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips the stale-SHA pre-flight when skipStaleShaCheck=true', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()], { getPullRequest: jest.fn() })

    const result = await heal({ ...baseArgs, octokit, payload, skipStaleShaCheck: true })

    expect(result.decision).toEqual('heal')
    expect(octokit.getPullRequest).not.toHaveBeenCalled()
  })

  it('skips when someone reran the run while this job waited for a runner', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([
      makeSibling({ id: payload.id, run_number: payload.run_number, run_attempt: 2 }),
      makeSibling({ conclusion: 'cancelled' }),
    ])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(/now on attempt 2/)
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it('skips when GitHub says the run started another attempt after the attempt check', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()], {
      reRunWorkflow: jest.fn().mockRejectedValue(new Error('This workflow is already running')),
    })

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(/started another attempt/)
  })

  it('throws other rerun errors', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling()], {
      reRunWorkflow: jest.fn().mockRejectedValue(new Error('Resource not accessible')),
    })

    await expect(heal({ ...baseArgs, octokit, payload })).rejects.toThrow('Resource not accessible')
  })

  it('ignores siblings on a different workflow path', async () => {
    const payload = makePayload()
    const octokit = makeOctokit([makeSibling({ path: '.github/workflows/other.yml' })])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.decision).toEqual('skip')
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })

  it.each([
    ['the run did not cancel', { conclusion: 'success' }, /not cancelled/],
    ['the run is a second attempt', { run_attempt: 2 }, /not the first/],
    ['a push triggered the run', { event: 'push' }, /not pull_request/],
  ])('skips without listing runs when %s', async (_label, overrides, reason) => {
    const payload = makePayload(overrides)
    const octokit = makeOctokit([makeSibling()])

    const result = await heal({ ...baseArgs, octokit, payload })

    expect(result.reason).toMatch(reason)
    expect(octokit.listWorkflowRunsForRepo).not.toHaveBeenCalled()
    expect(octokit.reRunWorkflow).not.toHaveBeenCalled()
  })
})

describe('runHealAction', () => {
  it('heals a stacked-PR concurrency cancellation end-to-end', async () => {
    Object.assign(mockedGithub.context, {
      eventName: 'workflow_run',
      repo: { owner: 'my-org', repo: 'my-repo' },
      payload: { workflow_run: makePayload() },
    })

    const reRunWorkflow = jest.fn().mockResolvedValue({})
    mockedGithub.getOctokit.mockReturnValue({
      rest: {
        actions: {
          listWorkflowRunsForRepo: jest.fn().mockResolvedValue({
            data: { workflow_runs: [makeSibling()] },
          }),
          reRunWorkflow,
        },
        pulls: {
          get: jest.fn().mockResolvedValue({ data: { head: { sha: 'sha-current' } } }),
        },
      },
    } as unknown as ReturnType<typeof github.getOctokit>)

    mockedCore.getInput.mockReturnValue('test-token')
    mockedCore.getBooleanInput.mockReturnValue(false)

    await runHealAction()

    expect(mockedCore.setOutput).toHaveBeenCalledWith('decision', 'heal')
    expect(mockedCore.setOutput).toHaveBeenCalledWith('rerun_run_id', '200')
    expect(mockedCore.setOutput).toHaveBeenCalledWith('dispatched', 'true')
    expect(reRunWorkflow).toHaveBeenCalledWith({
      owner: 'my-org',
      repo: 'my-repo',
      run_id: 200,
    })
    expect(mockedCore.setFailed).not.toHaveBeenCalled()
  })
})
