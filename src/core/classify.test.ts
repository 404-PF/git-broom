import { describe, expect, it } from 'vitest'
import type { BroomConfig } from '../types/index.js'
import { DEFAULT_BRANCH_NAMING } from '../core/config.js'
import { makeGitBranch } from '../test-utils/git-branch.js'
import { classifyBranches } from './classify.js'

const config: BroomConfig = {
  protectedBranches: [],
  staleDays: 90,
  dryRun: true,
  aggressive: false,
  json: false,
  skipConfirmation: false,
  verbose: false,
  branchNaming: DEFAULT_BRANCH_NAMING,
} as BroomConfig

const branch = (name: string) => makeGitBranch({ name })

describe('classifyBranches', () => {
  it('counts an old protected or merged branch as protected or merged, not stale', () => {
    const branches = [branch('main'), branch('feature/x'), branch('feature/y')]
    const classified = classifyBranches(
      branches,
      new Set(['feature/x']),
      new Set(['main', 'feature/x', 'feature/y']),
      config,
    )

    expect(classified.protected.map((b) => b.name)).toEqual(['main'])
    expect(classified.merged.map((b) => b.name)).toEqual(['feature/x'])
    expect(classified.stale.map((b) => b.name)).toEqual(['feature/y'])
  })
})
