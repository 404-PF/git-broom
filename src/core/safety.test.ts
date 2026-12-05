import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { BroomConfig } from '../types/index.js'

const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock }))

import { confirmAction, isProtectedBranch } from './safety.js'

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

function configWithProtectedPattern(pattern: string): BroomConfig {
  return { protectedBranches: [pattern] } as BroomConfig
}

describe('isProtectedBranch', () => {
  it('escapes every regex metacharacter except the wildcard', () => {
    const metacharacters = ['.', '+', '?', '[', ']', '(', ')', '{', '}', '|', '^', '$', '\\']

    for (const character of metacharacters) {
      const pattern = `release${character}suffix*`
      const literalBranch = `release${character}suffix/hotfix`
      const lookalike = 'releaseXsuffix/hotfix'
      const config = configWithProtectedPattern(pattern)

      expect(isProtectedBranch(literalBranch, config), `literal ${character}`).toBe(true)
      expect(isProtectedBranch(lookalike, config), `lookalike for ${character}`).toBe(false)
    }
  })

  it('does not let dots in release patterns match arbitrary characters', () => {
    const config = configWithProtectedPattern('release-1.*')

    expect(isProtectedBranch('release-1.0', config)).toBe(true)
    expect(isProtectedBranch('release-1.12', config)).toBe(true)
    expect(isProtectedBranch('release-1X0', config)).toBe(false)
    expect(isProtectedBranch('release-1-0', config)).toBe(false)
  })
})
