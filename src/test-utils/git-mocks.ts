import type { DanglingObject } from '../types/index.js'
import { type BranchStateReaders, composeBranchState, withDanglingResult } from '../core/git.js'

export function danglingObjectsResultAdapter(
  getDanglingObjects: (cwd?: string) => Promise<DanglingObject[]>,
) {
  return withDanglingResult(getDanglingObjects)
}

export function loadBranchStateAdapter(readers: BranchStateReaders) {
  return (staleDays: number, cwd?: string) => composeBranchState(readers, staleDays, cwd)
}
