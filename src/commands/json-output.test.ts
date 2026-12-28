import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BroomConfig, GitBranch } from '../types/index.js'

const gitMocks = await vi.hoisted(async () => {
  const { danglingObjectsResultAdapter } = await import('../test-utils/git-mocks.js')
  const getDanglingObjects = vi.fn()
  return {
    getCurrentBranch: vi.fn(),
    loadBranchState: vi.fn(),
    getUpstreamSyncedBranches: vi.fn(),
    getWorktreeBranches: vi.fn(),
    getDanglingObjects,
    getDanglingObjectsResult: vi.fn(danglingObjectsResultAdapter(getDanglingObjects)),
    getRemotes: vi.fn(),
    getGitDirSize: vi.fn(),
    deleteBranch: vi.fn(),
    pruneRemote: vi.fn(),
    garbageCollect: vi.fn(),
  }
})

const safetyMocks = vi.hoisted(() => ({
  isProtectedBranch: vi.fn(),
  filterSafeToDelete: vi.fn(),
  confirmAction: vi.fn(),
  dryRunWarning: vi.fn(),
}))

const hooksMocks = vi.hoisted(() => ({
  planHookInstall: vi.fn(),
}))

vi.mock('../core/git.js', () => gitMocks)
vi.mock('../core/safety.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/safety.js')>()),
  ...safetyMocks,
}))
vi.mock('../core/hooks.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/hooks.js')>()),
  ...hooksMocks,
}))

import { statusCommand } from './status.js'
import { branchesCommand } from './branches.js'
import { cleanCommand } from './clean.js'
import { objectsCommand } from './objects.js'
import { hooksInstallCommand } from './hooks.js'
import { daemonCommand } from './daemon.js'
import { makeConfig } from '../test-utils/config.js'
import { makeGitBranch } from '../test-utils/git-branch.js'

const baseConfig: BroomConfig = makeConfig({
  dryRun: true,
  json: true,
})

function makeBranch(
  name: string,
  daysAgo: number,
  subject: string,
): GitBranch {
  const date = new Date('2026-07-08T00:00:00.000Z')
  date.setUTCDate(date.getUTCDate() - daysAgo)

  return makeGitBranch({
    name,
    lastCommitDate: date,
    lastCommitHash: `${name}-hash`,
    tipSha: `${name}-sha`,
    lastCommitSubject: subject,
  })
}

describe('JSON command output', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>
  let originalExitCode: string | number | null | undefined

  beforeEach(async () => {
    vi.clearAllMocks()
    gitMocks.getUpstreamSyncedBranches.mockResolvedValue({ synced: new Set(), unverified: new Set() })
    const actualSafety = await vi.importActual<typeof import('../core/safety.js')>('../core/safety.js')
    safetyMocks.filterSafeToDelete.mockImplementation(actualSafety.filterSafeToDelete)
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    originalExitCode = process.exitCode
    process.exitCode = undefined
  })

  afterEach(() => {
    process.exitCode = originalExitCode
  })

  it('emits JSON for status', async () => {
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [makeBranch('main', 1, 'latest')],
      mergedNames: new Set(['main']),
      staleNames: new Set(),
    })
    gitMocks.getDanglingObjects.mockResolvedValue([{ type: 'blob', hash: 'abc123' }])
    gitMocks.getRemotes.mockResolvedValue(['origin'])
    gitMocks.getGitDirSize.mockResolvedValue(1024)

    await statusCommand(baseConfig)

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      currentBranch: 'main',
      totalBranches: 1,
      mergedBranches: 0,
      staleBranches: 0,
      danglingObjects: 1,
      gitDirSize: 1024,
      remotes: ['origin'],
      staleDays: 90,
    })
  })

  it('still emits status JSON when dangling object check fails', async () => {
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [makeBranch('main', 1, 'latest')],
      mergedNames: new Set(),
      staleNames: new Set(),
    })
    gitMocks.getDanglingObjects.mockRejectedValue(new Error('fsck failed'))
    gitMocks.getRemotes.mockResolvedValue([])
    gitMocks.getGitDirSize.mockResolvedValue(0)

    await statusCommand(baseConfig)

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      currentBranch: 'main',
      danglingObjects: null,
      danglingError: 'fsck failed',
    })
    expect(process.exitCode).toBe(1)
  })

  it('emits filtered JSON for branches', async () => {
    const merged = makeBranch('feature/merged', 5, 'merged work')
    const stale = makeBranch('feature/stale', 120, 'old work')
    const active = makeBranch('feature/active', 2, 'active work')
    const protectedBranch = makeBranch('main', 1, 'protected work')

    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [merged, stale, active, protectedBranch],
      mergedNames: new Set(['feature/merged']),
      staleNames: new Set(['feature/stale']),
    })
    safetyMocks.isProtectedBranch.mockImplementation((name: string) => name === 'main')

    await branchesCommand(baseConfig, { stale: true })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      staleDays: 90,
      counts: {
        total: 4,
        merged: 1,
        stale: 1,
        active: 1,
        protected: 1,
      },
      branches: [
        {
          name: 'feature/stale',
          category: 'stale',
          lastCommitDate: stale.lastCommitDate.toISOString(),
          lastCommitHash: 'feature/stale-hash',
          lastCommitSubject: 'old work',
        },
      ],
    })
  })

  it('does not count the checked-out or worktree branch as merged', async () => {
    const current = makeBranch('feature/cur', 5, 'current work')
    const inWorktree = makeBranch('feature/wt', 5, 'worktree work')
    const merged = makeBranch('feature/old', 5, 'merged work')

    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [current, inWorktree, merged],
      mergedNames: new Set(['feature/cur', 'feature/wt', 'feature/old']),
      staleNames: new Set(),
    })
    gitMocks.getCurrentBranch.mockResolvedValue('feature/cur')
    gitMocks.getWorktreeBranches.mockResolvedValue(['feature/wt'])
    safetyMocks.isProtectedBranch.mockReturnValue(false)

    await branchesCommand(baseConfig, { merged: true })

    const report = JSON.parse(logSpy.mock.calls[0]?.[0] as string)
    expect(report.counts).toMatchObject({ merged: 1, active: 2 })
    expect(report.branches.map((branch: { name: string }) => branch.name)).toEqual(['feature/old'])
  })

  it('includes merged and stale branches when both filters are enabled', async () => {
    const merged = makeBranch('feature/merged', 5, 'merged work')
    const stale = makeBranch('feature/stale', 120, 'old work')
    const active = makeBranch('feature/active', 2, 'active work')

    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [merged, stale, active],
      mergedNames: new Set(['feature/merged']),
      staleNames: new Set(['feature/stale']),
    })
    safetyMocks.isProtectedBranch.mockReturnValue(false)

    await branchesCommand(baseConfig, { merged: true, stale: true })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      staleDays: 90,
      counts: {
        total: 3,
        merged: 1,
        stale: 1,
        active: 1,
        protected: 0,
      },
      branches: [
        {
          name: 'feature/merged',
          category: 'merged',
          lastCommitDate: merged.lastCommitDate.toISOString(),
          lastCommitHash: 'feature/merged-hash',
          lastCommitSubject: 'merged work',
        },
        {
          name: 'feature/stale',
          category: 'stale',
          lastCommitDate: stale.lastCommitDate.toISOString(),
          lastCommitHash: 'feature/stale-hash',
          lastCommitSubject: 'old work',
        },
      ],
    })
  })

  it('emits JSON for clean dry-run with candidates and skips', async () => {
    const merged = makeBranch('feature/merged', 5, 'merged work')
    const stale = makeBranch('feature/stale', 120, 'old work')

    gitMocks.getGitDirSize.mockResolvedValue(4096)
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [merged, stale],
      mergedNames: new Set(['feature/merged']),
      staleNames: new Set(['feature/stale']),
    })
    gitMocks.getRemotes.mockResolvedValue(['origin'])
    safetyMocks.filterSafeToDelete.mockImplementation((branches: GitBranch[]) => ({
      safe: branches,
      skipped: [],
    }))

    await cleanCommand(baseConfig)

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      dryRun: true,
      aggressive: false,
      staleDays: 90,
      currentBranch: 'main',
      candidateBranches: [{ name: 'feature/merged', reason: 'merged' }],
      skippedBranches: ['feature/stale (unmerged)'],
      deletedBranches: [],
      failedBranches: [],
      remotes: ['origin'],
      prunedRemotes: [],
      failedRemotes: [],
      garbageCollectionRun: false,
      beforeSize: 4096,
      afterSize: 4096,
      spaceReclaimed: 0,
    })
  })

  it('emits JSON for objects without mutating in dry-run mode', async () => {
    gitMocks.getDanglingObjects.mockResolvedValue([
      { type: 'commit', hash: 'c1' },
      { type: 'blob', hash: 'b1' },
    ])

    await objectsCommand(baseConfig, { prune: true })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      pruneRequested: true,
      dryRun: true,
      total: 2,
      byType: {
        commit: 1,
        tree: 0,
        blob: 1,
        tag: 0,
      },
      objects: [
        { type: 'commit', hash: 'c1' },
        { type: 'blob', hash: 'b1' },
      ],
      pruned: false,
    })
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
  })

  it('emits JSON for empty objects prune requests without prompting or mutating', async () => {
    gitMocks.getDanglingObjects.mockResolvedValue([])
    safetyMocks.confirmAction.mockResolvedValue(true)

    await objectsCommand({ ...baseConfig, dryRun: false }, { prune: true })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      pruneRequested: true,
      dryRun: false,
      total: 0,
      byType: {
        commit: 0,
        tree: 0,
        blob: 0,
        tag: 0,
      },
      objects: [],
      pruned: false,
    })
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
  })

  it('rejects interactive JSON clean mutations so stdout stays machine-readable', async () => {
    const merged = makeBranch('feature/merged', 5, 'merged work')

    gitMocks.getGitDirSize.mockResolvedValue(4096)
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [merged],
      mergedNames: new Set(['feature/merged']),
      staleNames: new Set(),
    })
    gitMocks.getRemotes.mockResolvedValue(['origin'])
    safetyMocks.filterSafeToDelete.mockImplementation((branches: GitBranch[]) => ({
      safe: branches,
      skipped: [],
    }))

    const result = await cleanCommand({ ...baseConfig, dryRun: false, skipConfirmation: false })

    expect(result.deletedBranches).toEqual([])
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      candidateBranches: [{ name: 'feature/merged', reason: 'merged' }],
      deletedBranches: [],
      applied: false,
      error: expect.stringContaining('requires --yes'),
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled()
    expect(gitMocks.pruneRemote).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('rejects interactive JSON clean mutations even when no branches are eligible for deletion', async () => {
    gitMocks.getGitDirSize.mockResolvedValue(4096)
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [],
      mergedNames: new Set(),
      staleNames: new Set(),
    })
    gitMocks.getRemotes.mockResolvedValue(['origin'])
    safetyMocks.filterSafeToDelete.mockReturnValue({
      safe: [],
      skipped: [],
    })

    const result = await cleanCommand({ ...baseConfig, dryRun: false, skipConfirmation: false })

    expect(result.deletedBranches).toEqual([])
    expect(result.prunedRemotes).toEqual([])
    expect(result.garbageCollectionRun).toBe(false)
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      candidateBranches: [],
      applied: false,
      error: expect.stringContaining('requires --yes'),
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled()
    expect(gitMocks.pruneRemote).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('rejects interactive JSON hook installs so stdout stays machine-readable', async () => {
    hooksMocks.planHookInstall.mockResolvedValue({
      hooksDirectory: '/repo/.git/hooks',
      installed: ['post-checkout'],
      alreadyInstalled: [],
    })

    await hooksInstallCommand({ ...baseConfig, dryRun: false, skipConfirmation: false })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      installed: ['post-checkout'],
      applied: false,
      error: expect.stringContaining('requires --yes'),
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(hooksMocks.planHookInstall).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBe(1)
  })

  it('rejects interactive JSON daemon runs so stdout stays machine-readable', async () => {
    await daemonCommand({
      ...baseConfig,
      dryRun: false,
      skipConfirmation: false,
      schedule: { interval: 'daily' },
    }, { runOnce: true })

    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual({
      applied: false,
      error: expect.stringContaining('requires --yes'),
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(gitMocks.deleteBranch).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('records failed branch deletions and sets a non-zero exit code', async () => {
    const merged = makeBranch('feature/merged', 5, 'merged work')

    gitMocks.getGitDirSize.mockResolvedValue(4096)
    gitMocks.getCurrentBranch.mockResolvedValue('main')
    gitMocks.loadBranchState.mockResolvedValue({
      localBranches: [merged],
      mergedNames: new Set(['feature/merged']),
      staleNames: new Set(),
    })
    gitMocks.getRemotes.mockResolvedValue([])
    gitMocks.deleteBranch.mockRejectedValue(new Error('branch is checked out'))
    safetyMocks.filterSafeToDelete.mockImplementation((branches: GitBranch[]) => ({
      safe: branches,
      skipped: [],
    }))
    safetyMocks.confirmAction.mockResolvedValue(true)

    const result = await cleanCommand({ ...baseConfig, dryRun: false, skipConfirmation: true })

    expect(result.deletedBranches).toEqual([])
    expect(result.failedBranches).toEqual([{ name: 'feature/merged', error: 'branch is checked out' }])
    expect(process.exitCode).toBe(1)
  })

  it('rejects interactive JSON object prune mutations so stdout stays machine-readable', async () => {
    gitMocks.getDanglingObjects.mockResolvedValue([{ type: 'commit', hash: 'c1' }])

    const result = await objectsCommand({ ...baseConfig, dryRun: false, skipConfirmation: false }, { prune: true })

    expect(result.pruned).toBe(false)
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({
      pruned: false,
      applied: false,
      error: expect.stringContaining('requires --yes'),
    })
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })
})
