import type { GitBranch } from '../types/index.js'

export function makeGitBranch(overrides: Partial<GitBranch> & { name: string }): GitBranch {
  return {
    lastCommitDate: new Date('2020-01-01'),
    lastCommitHash: 'abc',
    lastCommitSubject: 'subject',
    ...overrides,
  }
}
