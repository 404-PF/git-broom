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

  it('treats authors sharing only a name or only an email as distinct', () => {
    const sameNameOtherEmail: BranchAuthor = { name: 'Alice', email: 'alice@other.example' }
    const otherNameSameEmail: BranchAuthor = { name: 'Alicia', email: 'alice@example.com' }
    const authors = new Map<string, BranchAuthor>([
      ['a', alice],
      ['b', sameNameOtherEmail],
      ['c', otherNameSameEmail],
    ])

    expect(countBranchesByAuthor(authors)).toEqual([
      { ...alice, branches: 1 },
      { ...sameNameOtherEmail, branches: 1 },
      { ...otherNameSameEmail, branches: 1 },
    ])
  })

  it('does not merge authors whose names contain angle-bracket delimiters', () => {
    const tricky: BranchAuthor = { name: 'Alice<x', email: 'y>@example.com' }
    const other: BranchAuthor = { name: 'Alice', email: 'x>y@example.com' }
    const authors = new Map<string, BranchAuthor>([
      ['a', tricky],
      ['b', other],
    ])

    expect(countBranchesByAuthor(authors)).toHaveLength(2)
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
