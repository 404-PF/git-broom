import type { BroomConfig, GitBranch } from '../types/index.js'
import { getCurrentBranch, getWorktreeBranches, loadBranchState } from './git.js'
import { filterSafeToDelete, isProtectedBranch } from './safety.js'

export interface ClassifiedBranches {
  merged: GitBranch[]
  stale: GitBranch[]
  active: GitBranch[]
  protected: GitBranch[]
}

export interface CleanupState {
  currentBranch: string | null
  localBranches: GitBranch[]
  mergedNames: Set<string>
  staleNames: Set<string>
  classified: ClassifiedBranches
  worktreeBranches: string[]
}

export async function loadCleanupState(config: BroomConfig, cwd?: string): Promise<CleanupState> {
  const currentBranch = await getCurrentBranch(cwd)
  const { localBranches, mergedNames, staleNames } = await loadBranchState(config.staleDays, cwd)
  const classified = classifyBranches(localBranches, mergedNames, staleNames, config)
  const worktreeBranches = await getWorktreeBranches(cwd)
  return { currentBranch, localBranches, mergedNames, staleNames, classified, worktreeBranches }
}

// Shared by `status` and `clean` so the merged count always matches what `clean` would delete.
export function getDeletableMerged(state: CleanupState, config: BroomConfig): GitBranch[] {
  return filterSafeToDelete(
    state.classified.merged,
    state.currentBranch,
    config,
    state.worktreeBranches,
  ).safe
}

// Precedence: protected, then merged, then stale. A branch is only stale if it is neither protected nor merged.
export function classifyBranches(
  localBranches: GitBranch[],
  mergedNames: Set<string>,
  staleNames: Set<string>,
  config: BroomConfig,
): ClassifiedBranches {
  const classified: ClassifiedBranches = { merged: [], stale: [], active: [], protected: [] }

  for (const branch of localBranches) {
    if (isProtectedBranch(branch.name, config)) {
      classified.protected.push(branch)
    } else if (mergedNames.has(branch.name)) {
      classified.merged.push(branch)
    } else if (staleNames.has(branch.name)) {
      classified.stale.push(branch)
    } else {
      classified.active.push(branch)
    }
  }

  return classified
}
