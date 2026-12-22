import { describe, expect, it, vi, beforeEach } from 'vitest'

const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock }))

import { confirmAction, filterSafeToDelete, isProtectedBranch } from './safety.js'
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

  it('defaults to No so a bare Enter does not confirm the mutation', async () => {
    confirmMock.mockResolvedValue(false)

    await expect(confirmAction('about to delete', false)).resolves.toBe(false)
    expect(confirmMock).toHaveBeenCalledWith({ message: 'Proceed?', default: false })
  })

  it('rethrows unexpected errors', async () => {
    confirmMock.mockRejectedValue(new Error('boom'))

    await expect(confirmAction('about to delete', false)).rejects.toThrow('boom')
  })
})

describe('isProtectedBranch', () => {
  const config = { protectedBranches: ['hotfix-?', 'rel-*'], staleDays: 90, dryRun: true, aggressive: false, skipConfirmation: false, verbose: false, json: false } satisfies BroomConfig

  it('treats regex metacharacters in protected patterns as literal characters', () => {
    const metacharacters = ['.', '+', '?', '[', ']', '(', ')', '{', '}', '|', '^', '$', '\\']

    for (const character of metacharacters) {
      const patternConfig = { ...config, protectedBranches: [`release${character}suffix*`] }
      expect(isProtectedBranch(`release${character}suffix/hotfix`, patternConfig), `literal ${character}`).toBe(true)
      expect(isProtectedBranch('releaseXsuffix/hotfix', patternConfig), `lookalike for ${character}`).toBe(false)
    }
  })

  it('treats ? as a literal character in protected patterns', () => {
    expect(isProtectedBranch('hotfix-?', config)).toBe(true)
    expect(isProtectedBranch('hotfix-1', config)).toBe(false)
  })

  it('supports * wildcards in protected patterns', () => {
    expect(isProtectedBranch('rel-2024/x', config)).toBe(true)
    expect(isProtectedBranch('feature/rel-x', config)).toBe(false)
  })

  it('does not treat . before * as a regex wildcard', () => {
    const patternConfig = { ...config, protectedBranches: ['release-1.*'] }
    expect(isProtectedBranch('release-1.0', patternConfig)).toBe(true)
    expect(isProtectedBranch('release-1X0', patternConfig)).toBe(false)
    expect(isProtectedBranch('release-1-0', patternConfig)).toBe(false)
  })

  it('reflects later changes to protectedBranches', () => {
    const mutable = { ...config, protectedBranches: ['old'] }
    expect(isProtectedBranch('new-branch', mutable)).toBe(false)
    mutable.protectedBranches.push('new-branch')
    expect(isProtectedBranch('new-branch', mutable)).toBe(true)
  })
})

describe('filterSafeToDelete', () => {
  const config = { protectedBranches: [], staleDays: 90, dryRun: true, aggressive: false, skipConfirmation: false, verbose: false, json: false } satisfies BroomConfig
  const branch = (name: string): GitBranch => ({
    name,
    lastCommitDate: new Date(0),
    lastCommitHash: '',
    lastCommitSubject: '',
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

  it('treats regex metacharacters in wildcard protection patterns literally', () => {
    const protectedConfig = { ...config, protectedBranches: ['release-1.0*'] }
    const { safe, skipped } = filterSafeToDelete(
      [branch('release-1.0-rc'), branch('release-1X0-rc')],
      'main',
      protectedConfig,
    )
    expect(safe.map((b) => b.name)).toEqual(['release-1X0-rc'])
    expect(skipped).toEqual(['release-1.0-rc (protected)'])
  })
})
