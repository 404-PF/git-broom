import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BroomConfig } from '../types/index.js'

const gitMocks = vi.hoisted(() => ({
  getDanglingObjects: vi.fn(),
  getDanglingObjectsResult: vi.fn(async (cwd?: string) => {
    try {
      return { objects: await gitMocks.getDanglingObjects(cwd) }
    } catch (error) {
      return { objects: [], error: error instanceof Error ? error.message : String(error) }
    }
  }),
  garbageCollect: vi.fn(),
  findMissingObjects: vi.fn(async (hashes: string[]) => new Set(hashes)),
}))

const safetyMocks = vi.hoisted(() => ({
  confirmAction: vi.fn(),
  dryRunWarning: vi.fn(),
}))

vi.mock('../core/git.js', () => gitMocks)
vi.mock('../core/safety.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/safety.js')>()),
  ...safetyMocks,
}))

import { objectsCommand } from './objects.js'

const baseConfig: BroomConfig = {
  protectedBranches: ['main', 'master', 'develop'],
  staleDays: 90,
  dryRun: false,
  aggressive: false,
  skipConfirmation: false,
  verbose: false,
  json: false,
}

const danglingObjects = [
  { type: 'blob' as const, hash: 'abc123' },
  { type: 'commit' as const, hash: 'def456' },
]

describe('objectsCommand prune', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let originalExitCode: string | number | null | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    originalExitCode = process.exitCode
    process.exitCode = undefined
    gitMocks.getDanglingObjects.mockResolvedValue(danglingObjects)
    gitMocks.garbageCollect.mockImplementation(async () => {
      gitMocks.getDanglingObjects.mockResolvedValue([])
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.exitCode = originalExitCode
  })

  it('runs garbage collection after confirmation in text mode', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)

    const report = await objectsCommand({ ...baseConfig, aggressive: true }, { prune: true }, '/repo')

    expect(safetyMocks.confirmAction).toHaveBeenCalledWith('Prune 2 dangling objects?', false)
    expect(gitMocks.garbageCollect).toHaveBeenCalledWith(true, '/repo', { pruneNow: true })
    expect(report.pruned).toBe(true)
  })

  it('aborts without garbage collection when the user declines', async () => {
    safetyMocks.confirmAction.mockResolvedValue(false)

    const report = await objectsCommand(baseConfig, { prune: true }, '/repo')

    expect(safetyMocks.confirmAction).toHaveBeenCalledTimes(1)
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(report.pruned).toBe(false)
  })

  it('does not prompt or collect in dry-run mode', async () => {
    const report = await objectsCommand({ ...baseConfig, dryRun: true }, { prune: true }, '/repo')

    expect(safetyMocks.dryRunWarning).toHaveBeenCalledTimes(1)
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(report.pruned).toBe(false)
  })

  it('refuses JSON prune without --yes and does not prompt', async () => {
    const report = await objectsCommand({ ...baseConfig, json: true }, { prune: true }, '/repo')

    expect(process.exitCode).toBe(1)
    expect(safetyMocks.confirmAction).not.toHaveBeenCalled()
    expect(gitMocks.garbageCollect).not.toHaveBeenCalled()
    expect(report.pruned).toBe(false)
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({ pruned: false, applied: false })
  })

  it('reports pruned in JSON mode with --yes', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(gitMocks.garbageCollect).toHaveBeenCalledWith(false, '/repo', { pruneNow: true })
    expect(report.pruned).toBe(true)
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string).pruned).toBe(true)
  })

  it('does not report pruned when reflog-held objects survive garbage collection', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.garbageCollect.mockResolvedValueOnce(undefined)

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.pruned).toBe(false)
    expect(report.removed).toBe(0)
    expect(report.remaining).toBe(2)
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject({ pruned: false, removed: 0, remaining: 2 })
  })

  it('reports only the objects actually removed', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.garbageCollect.mockImplementationOnce(async () => {
      gitMocks.getDanglingObjects.mockResolvedValue([danglingObjects[0]])
    })

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.pruned).toBe(true)
    expect(report.removed).toBe(1)
    expect(report.remaining).toBe(1)
  })

  it('does not count objects that left the dangling list but still exist', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.garbageCollect.mockImplementationOnce(async () => {
      gitMocks.getDanglingObjects.mockResolvedValue([])
    })
    gitMocks.findMissingObjects.mockImplementation(async (hashes: string[]) => new Set(hashes.filter((h) => h !== 'abc123')))

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.removed).toBe(1)
    expect(report.remaining).toBe(0)
    gitMocks.findMissingObjects.mockImplementation(async (hashes: string[]) => new Set(hashes))
  })

  it('reports a verification failure as postPruneError instead of counting removals', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.getDanglingObjects.mockResolvedValueOnce(danglingObjects).mockResolvedValueOnce([])
    gitMocks.findMissingObjects.mockRejectedValueOnce(new Error('cat-file boom'))

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.postPruneError).toBe('cat-file boom')
    expect(report.removed).toBeUndefined()
    expect(report.pruned).toBe(false)
  })

  it('reports a post-GC scan failure in postPruneError, not fsckError', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.getDanglingObjects.mockResolvedValueOnce(danglingObjects).mockRejectedValueOnce(new Error('fsck boom'))

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.postPruneError).toBe('fsck boom')
    expect(report.fsckError).toBeUndefined()
    expect(report.pruned).toBe(false)
  })

  it('counts removals by hash when new dangling objects appear during prune', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    const newObject = { type: 'blob' as const, hash: 'new789' }
    gitMocks.garbageCollect.mockImplementationOnce(async () => {
      gitMocks.getDanglingObjects.mockResolvedValue([danglingObjects[1], newObject])
    })

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.removed).toBe(1)
    expect(report.remaining).toBe(2)
  })

  it('emits JSON with gcError and exit code 1 when garbage collection fails', async () => {
    safetyMocks.confirmAction.mockResolvedValue(true)
    gitMocks.garbageCollect.mockRejectedValueOnce(new Error('gc.pid exists'))

    const report = await objectsCommand(
      { ...baseConfig, json: true, skipConfirmation: true },
      { prune: true },
      '/repo',
    )

    expect(report.pruned).toBe(false)
    expect(report.gcError).toBe('gc.pid exists')
    expect(process.exitCode).toBe(1)
    const emitted = JSON.parse(logSpy.mock.calls[0]?.[0] as string)
    expect(emitted.pruned).toBe(false)
    expect(emitted.gcError).toBe('gc.pid exists')
  })
})
