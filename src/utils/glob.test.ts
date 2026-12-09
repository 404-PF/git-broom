import { describe, expect, it } from 'vitest'
import { matchesGlob } from './glob.js'

describe('matchesGlob', () => {
  it('matches ? only when singleCharWildcard is enabled', () => {
    expect(matchesGlob('release/a', 'release/?', { singleCharWildcard: true })).toBe(true)
    expect(matchesGlob('release/a', 'release/?', { singleCharWildcard: false })).toBe(false)
    expect(matchesGlob('release/?', 'release/?', { singleCharWildcard: false })).toBe(true)
  })

  it('supports * across characters', () => {
    expect(matchesGlob('dependabot/npm/x', 'dependabot/*', { singleCharWildcard: false })).toBe(true)
    expect(matchesGlob('dependabot', 'dependabot/*', { singleCharWildcard: false })).toBe(false)
  })
})
