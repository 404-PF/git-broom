import type { BroomConfig, GitBranch } from '../types/index.js'
import { getCurrentBranch, getWorktreeBranches, loadBranchState } from './git.js'
import { filterSafeToDelete, isProtectedBranch } from './safety.js'

export interface ClassifiedBranches {
  merged: GitBranch[]
  stale: GitBranch[]
  active: GitBranch[]
  protected: GitBranch[]
}

export interface LoadedClassifiedBranches {
  localBranches: GitBranch[]
  mergedNames: Set<string>
  staleNames: Set<string>
  classified: ClassifiedBranches
}

export interface CleanupState extends LoadedClassifiedBranches {
  currentBranch: string | null
  worktreeBranches: string[]
}

export async function loadClassifiedBranches(
  config: BroomConfig,
  staleDays: number,
  cwd?: string,
): Promise<LoadedClassifiedBranches> {
  const { localBranches, mergedNames, staleNames } = await loadBranchState(staleDays, cwd)
  const classified = classifyBranches(localBranches, mergedNames, staleNames, config)
  return { localBranches, mergedNames, staleNames, classified }
}

export async function loadCleanupState(
  config: BroomConfig,
  cwd?: string,
  staleDays = config.staleDays,
): Promise<CleanupState> {
  const currentBranch = await getCurrentBranch(cwd)
  const loaded = await loadClassifiedBranches(config, staleDays, cwd)
  const worktreeBranches = await getWorktreeBranches(cwd)
  return { currentBranch, ...loaded, worktreeBranches }
}

// Shared by `status` and `clean` so the merged count always matches what `clean` would delete.
export function filterDeletableMerged(
  merged: GitBranch[],
  state: Pick<CleanupState, 'currentBranch' | 'worktreeBranches'>,
  config: BroomConfig,
): { safe: GitBranch[]; skipped: string[] } {
  return filterSafeToDelete(merged, state.currentBranch, config, state.worktreeBranches)
}

export function getDeletableMerged(state: CleanupState, config: BroomConfig): GitBranch[] {
  return filterDeletableMerged(state.classified.merged, state, config).safe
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
