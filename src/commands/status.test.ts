import { describe, expect, it, vi } from 'vitest'
import type { BranchAuthor, BroomConfig, GitBranch } from '../types/index.js'
import { buildStatusReport, countBranchesByAuthor, statusCommand } from './status.js'
import { DEFAULT_BRANCH_NAMING } from '../core/config.js'

vi.mock('../core/git.js', () => ({
  getAllBranches: vi.fn(),
  getBranchAuthors: vi.fn(),
  getCurrentBranch: vi.fn(async () => 'feature'),
  loadBranchState: vi.fn(),
  getDanglingObjectsResult: vi.fn(async () => ({ objects: [] })),
  getRemotes: vi.fn(async () => []),
  getGitDirSize: vi.fn(async () => 0),
  getWorktreeBranches: vi.fn(async () => []),
}))

const alice: BranchAuthor = { name: 'Alice', email: 'alice@example.com' }
const bob: BranchAuthor = { name: 'Bob', email: 'bob@example.com' }

describe('buildStatusReport merged count', () => {
  it('excludes protected and current branches from the merged count', async () => {
    const git = await import('../core/git.js')
    const branches = [
      { name: 'main' },
      { name: 'feature' },
      { name: 'done-1' },
      { name: 'done-2' },
      { name: 'active' },
    ] as GitBranch[]
    vi.mocked(git.loadBranchState).mockResolvedValue({
      localBranches: branches,
      mergedNames: new Set(['main', 'feature', 'done-1', 'done-2']),
      staleNames: new Set(),
    } as Awaited<ReturnType<typeof git.loadBranchState>>)

    const config = {
      protectedBranches: ['main'],
      staleDays: 90,
      dryRun: true,
      aggressive: false,
      skipConfirmation: false,
      verbose: false,
      branchNaming: DEFAULT_BRANCH_NAMING,
    } as BroomConfig

    const report = await buildStatusReport(config)
    expect(report.mergedBranches).toBe(2)
  })

  it('excludes merged branches checked out in other worktrees', async () => {
    const git = await import('../core/git.js')
    vi.mocked(git.loadBranchState).mockResolvedValue({
      localBranches: [{ name: 'done-1' }, { name: 'done-2' }] as GitBranch[],
      mergedNames: new Set(['done-1', 'done-2']),
      staleNames: new Set(),
    } as Awaited<ReturnType<typeof git.loadBranchState>>)
    vi.mocked(git.getWorktreeBranches).mockResolvedValueOnce(['done-2'])

    const config = {
      protectedBranches: [],
      staleDays: 90,
      dryRun: true,
      aggressive: false,
      skipConfirmation: false,
      verbose: false,
      json: false,
      branchNaming: DEFAULT_BRANCH_NAMING,
    } as BroomConfig

    const report = await buildStatusReport(config)
    expect(report.mergedBranches).toBe(1)
  })
})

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
    const tricky: BranchAuthor = { name: 'Alice<x', email: 'y@example.com' }
    const other: BranchAuthor = { name: 'Alice', email: 'x<y@example.com' }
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

describe('statusCommand remote names', () => {
  const remoteName = 'origin\u001b[31m'

  function statusConfig(json: boolean): BroomConfig {
    return {
      protectedBranches: [],
      staleDays: 90,
      dryRun: true,
      aggressive: false,
      skipConfirmation: false,
      verbose: false,
      json,
      branchNaming: DEFAULT_BRANCH_NAMING,
    } as BroomConfig
  }

  async function mockRemotes() {
    const git = await import('../core/git.js')
    vi.mocked(git.loadBranchState).mockResolvedValue({
      localBranches: [],
      mergedNames: new Set(),
      staleNames: new Set(),
    } as Awaited<ReturnType<typeof git.loadBranchState>>)
    vi.mocked(git.getRemotes).mockResolvedValueOnce([remoteName])
  }

  it('escapes control characters in the human-readable remotes row', async () => {
    await mockRemotes()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await statusCommand(statusConfig(false), '/repo')
      const remotesRow = logSpy.mock.calls
        .map((args) => args.join(' '))
        .find((line) => line.includes('Remotes'))
      expect(remotesRow).toBeDefined()
      expect(remotesRow).not.toContain('\u001b')
      expect(remotesRow).toContain('origin\\u001b[31m')
    } finally {
      logSpy.mockRestore()
    }
  })

  it('keeps the raw remote name in JSON output', async () => {
    await mockRemotes()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const report = await statusCommand(statusConfig(true), '/repo')
      expect(report.remotes).toEqual([remoteName])
      const output = logSpy.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(JSON.parse(output).remotes).toEqual([remoteName])
    } finally {
      logSpy.mockRestore()
    }
  })
})
