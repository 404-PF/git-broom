import type { BroomConfig } from '../types/index.js'

export function makeConfig(overrides: Partial<BroomConfig> = {}): BroomConfig {
  return {
    protectedBranches: ['main', 'master', 'develop', 'release', 'production'],
    staleDays: 90,
    dryRun: false,
    aggressive: false,
    skipConfirmation: false,
    verbose: false,
    json: false,
    ...overrides,
  }
}
