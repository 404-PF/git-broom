import type { DanglingObject, GitBranch } from '../types/index.js'

type GetDanglingObjects = (cwd?: string) => Promise<DanglingObject[]>

export function danglingObjectsResultAdapter(getDanglingObjects: GetDanglingObjects) {
  return async (cwd?: string): Promise<{ objects: DanglingObject[]; error?: string }> => {
    try {
      return { objects: await getDanglingObjects(cwd) }
    } catch (error) {
      return { objects: [], error: error instanceof Error ? error.message : String(error) }
    }
  }
}

export function loadBranchStateAdapter(deps: {
  getLocalBranches: (cwd?: string) => Promise<GitBranch[]>
  getMergedBranches: (cwd?: string) => Promise<string[]>
  getStaleBranches: (staleDays: number, cwd?: string) => Promise<{ name: string }[]>
}) {
  return async (staleDays: number, cwd?: string) => ({
    localBranches: await deps.getLocalBranches(cwd),
    mergedNames: new Set(await deps.getMergedBranches(cwd)),
    staleNames: new Set((await deps.getStaleBranches(staleDays, cwd)).map((b) => b.name)),
  })
}
