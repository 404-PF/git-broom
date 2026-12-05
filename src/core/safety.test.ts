import { describe, expect, it, vi, beforeEach } from 'vitest'

const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock }))

import { confirmAction, filterSafeToDelete } from './safety.js'
import type { BroomConfig, GitBranch } from '../types/index.js'

describe('confirmAction', () => {
  beforeEach(() => {
    confirmMock.mockReset()
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  it('returns false and sets exit code 130 on Ctrl+C', async () => {
    const originalExitCode = process.exitCode
    const err = new Error('User force closed the prompt')
    err.name = 'ExitPromptError'
    confirmMock.mockRejectedValue(err)

    try {
      await expect(confirmAction('about to delete', false)).resolves.toBe(false)
      expect(process.exitCode).toBe(130)
    } finally {
      process.exitCode = originalExitCode
    }
  })

  it('rethrows unexpected errors', async () => {
    confirmMock.mockRejectedValue(new Error('boom'))

    await expect(confirmAction('about to delete', false)).rejects.toThrow('boom')
  })
})

describe('filterSafeToDelete', () => {
  const config = { protectedBranches: [], staleDays: 90, dryRun: true, aggressive: false, skipConfirmation: false, verbose: false, json: false } satisfies BroomConfig
  const branch = (name: string): GitBranch => ({
    name,
    lastCommitDate: new Date(0),
    lastCommitHash: '',
    lastCommitSubject: '',
    isMerged: false,
    isRemote: false,
  })

  it('skips branches checked out in any worktree', () => {
    const { safe, skipped } = filterSafeToDelete(
      [branch('feature-x'), branch('feature-y')],
      'main',
      config,
      ['feature-x'],
    )
    expect(safe.map((b) => b.name)).toEqual(['feature-y'])
    expect(skipped).toEqual(['feature-x (checked out in a worktree)'])
  })
})
