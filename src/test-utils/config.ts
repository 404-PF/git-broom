import type { BroomConfig } from '../types/index.js'
import { createDefaultConfig } from '../core/config.js'

export function makeConfig(overrides: Partial<BroomConfig> = {}): BroomConfig {
  return {
    ...createDefaultConfig(),
    ...overrides,
  }
}
