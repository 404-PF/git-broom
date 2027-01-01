import { describe, expect, it } from 'vitest'
import { matchesGlob, matchesGlobWithQuestionMark } from './glob.js'

describe('matchesGlob', () => {
  it('matches ? only when using the question-mark variant', () => {
    expect(matchesGlobWithQuestionMark('release/a', 'release/?')).toBe(true)
    expect(matchesGlob('release/a', 'release/?')).toBe(false)
    expect(matchesGlob('release/?', 'release/?')).toBe(true)
  })

  it('supports * across characters', () => {
    expect(matchesGlob('dependabot/npm/x', 'dependabot/*')).toBe(true)
    expect(matchesGlob('dependabot', 'dependabot/*')).toBe(false)
  })
})
