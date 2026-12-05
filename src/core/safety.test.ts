import { describe, expect, it, vi, beforeEach } from 'vitest'

const confirmMock = vi.hoisted(() => vi.fn())

vi.mock('@inquirer/prompts', () => ({ confirm: confirmMock }))

import { confirmAction } from './safety.js'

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
