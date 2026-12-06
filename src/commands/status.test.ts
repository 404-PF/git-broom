import { describe, expect, it } from 'vitest'
import type { BranchAuthor } from '../types/index.js'
import { countBranchesByAuthor } from './status.js'

const alice: BranchAuthor = { name: 'Alice', email: 'alice@example.com' }
const bob: BranchAuthor = { name: 'Bob', email: 'bob@example.com' }

describe('countBranchesByAuthor', () => {
  it('groups branches by name and email and sorts by count descending', () => {
    const authors = new Map<string, BranchAuthor>([
      ['feature-1', bob],
      ['feature-2', alice],
      ['feature-3', alice],
      ['feature-4', { ...alice }],
    ])

    expect(countBranchesByAuthor(authors)).toEqual([
      { ...alice, branches: 3 },
      { ...bob, branches: 1 },
    ])
  })

  it('keeps insertion order for ties', () => {
    const authors = new Map<string, BranchAuthor>([
      ['one', bob],
      ['two', alice],
    ])

    expect(countBranchesByAuthor(authors).map((entry) => entry.name)).toEqual(['Bob', 'Alice'])
  })

  it('returns an empty array when there are no authors', () => {
    expect(countBranchesByAuthor(new Map())).toEqual([])
  })
})
