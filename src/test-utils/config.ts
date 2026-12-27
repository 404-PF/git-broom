import type { BroomConfig } from '../types/index.js'
import { BUILT_IN_PROTECTED_BRANCHES } from '../core/safety.js'
import { DEFAULT_BRANCH_NAMING } from '../core/config.js'

export function makeConfig(overrides: Partial<BroomConfig> = {}): BroomConfig {
  return {
    protectedBranches: [...BUILT_IN_PROTECTED_BRANCHES],
    staleDays: 90,
    dryRun: false,
    aggressive: false,
    skipConfirmation: false,
    verbose: false,
    json: false,
    branchNaming: structuredClone(DEFAULT_BRANCH_NAMING),
    ...overrides,
  }
}
