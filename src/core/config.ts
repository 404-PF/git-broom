import { z } from 'zod'
import { readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { logger } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import type { BranchNamingConfig, BroomConfig } from '../types/index.js'

export const DEFAULT_BRANCH_NAMING: BranchNamingConfig = {
  requireTicket: true,
  requirePrefix: true,
  ticketPattern: '[A-Z]+-\\d+',
  allowedPrefixes: ['feature', 'fix', 'bugfix', 'chore', 'docs', 'refactor', 'test'],
  ignorePatterns: [],
}

const DEFAULT_CONFIG: Omit<BroomConfig, 'schedule'> = {
  protectedBranches: ['main', 'master', 'develop'],
  staleDays: 90,
  dryRun: true,
  aggressive: false,
  skipConfirmation: false,
  verbose: false,
  json: false,
  branchNaming: DEFAULT_BRANCH_NAMING,
}

// Returns true when a character class could match '-' (literal or inside a range).
function classMayMatchHyphen(value: string, start: number): boolean {
  const tokens: string[] = []
  for (let index = start + 1; index < value.length; ) {
    const character = value[index]
    if (character === ']') break
    if (character === '\\') {
      const escape = value.slice(index, index + 2)
      if (escape !== '\\d') return true
      tokens.push(escape)
      index += 2
      continue
    }
    tokens.push(character)
    index++
  }

  for (let i = 0; i < tokens.length; ) {
    const atom = tokens[i]
    if (tokens[i + 1] === '-' && i + 2 < tokens.length) {
      const high = tokens[i + 2]
      if (atom.length !== 1 || high.length !== 1) return true
      if (atom <= '-' && '-' <= high) return true
      i += 3
      continue
    }
    if (atom === '-') return true
    i++
  }
  return false
}

function hasAmbiguousUnboundedQuantifiers(value: string): boolean {
  let inCharacterClass = false
  let escaped = false
  let hasUnboundedQuantifier = false
  let hasLiteralHyphenSinceUnbounded = false
  let previousAtomIsHyphen = false
  let hasBroadAtom = false

  const recordUnboundedQuantifier = () => {
    if (previousAtomIsHyphen) return true
    if (hasUnboundedQuantifier && (!hasLiteralHyphenSinceUnbounded || hasBroadAtom)) {
      return true
    }
    hasUnboundedQuantifier = true
    hasLiteralHyphenSinceUnbounded = false
    previousAtomIsHyphen = false
    return false
  }

  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (escaped) {
      if (character !== 'd' && character !== '-') hasBroadAtom = true
      previousAtomIsHyphen = character === '-'
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (character === '[') {
      inCharacterClass = true
      hasBroadAtom ||= value[index + 1] === '^' || classMayMatchHyphen(value, index)
      previousAtomIsHyphen = false
      continue
    }
    if (character === ']') {
      inCharacterClass = false
      previousAtomIsHyphen = false
      continue
    }
    if (inCharacterClass) continue

    if (character === '.') {
      hasBroadAtom = true
      previousAtomIsHyphen = false
      continue
    }
    if (character === '*' || character === '+') {
      if (recordUnboundedQuantifier()) return true
      continue
    }
    if (character === '?') {
      previousAtomIsHyphen = false
      continue
    }
    if (character === '{') {
      const end = value.indexOf('}', index + 1)
      if (end === -1) return false
      const quantifier = value.slice(index + 1, end)
      if (quantifier.endsWith(',') && recordUnboundedQuantifier()) return true
      index = end
      continue
    }
    if (character === '-') {
      hasLiteralHyphenSinceUnbounded = true
      previousAtomIsHyphen = true
      continue
    }
    previousAtomIsHyphen = false
  }

  return false
}

const MAX_QUANTIFIER_BOUND = 100

// Ticket patterns are intentionally limited to a small, bounded regex subset so
// malformed repository config cannot stall a Git hook with catastrophic backtracking.
export function isSafeTicketPattern(value: string): boolean {
  if (value.length > 128 || /[()|]/.test(value) || /\\[1-9]/.test(value)) {
    return false
  }

  try {
    new RegExp(value)
  } catch {
    return false
  }

  if (hasAmbiguousUnboundedQuantifiers(value)) return false

  let inCharacterClass = false
  let escaped = false
  let quantifierCount = 0

  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (escaped) {
      escaped = false
      continue
    }
    if (character === '\\') {
      escaped = true
      continue
    }
    if (character === '[') {
      inCharacterClass = true
      continue
    }
    if (character === ']') {
      inCharacterClass = false
      continue
    }
    if (!inCharacterClass && '*+?'.includes(character)) {
      quantifierCount++
    } else if (!inCharacterClass && character === '{') {
      const end = value.indexOf('}', index + 1)
      const bounds = end === -1 ? null : /^(\d+)(?:,(\d*))?$/.exec(value.slice(index + 1, end))
      if (!bounds || [bounds[1], bounds[2]].some((bound) => Number(bound) > MAX_QUANTIFIER_BOUND)) {
        return false
      }
      quantifierCount++
      index = end
    }

    if (quantifierCount > 2) return false
  }

  return !inCharacterClass && !escaped
}

function cloneDefaultBranchNaming(): BranchNamingConfig {
  return structuredClone(DEFAULT_BRANCH_NAMING)
}

const scheduleSchema = z.object({
  interval: z.enum(['daily', 'weekly', 'monthly']),
  logFile: z.string().min(1).optional(),
})

const branchNamingSchema = z.object({
  requireTicket: z.boolean().default(DEFAULT_BRANCH_NAMING.requireTicket),
  requirePrefix: z.boolean().default(DEFAULT_BRANCH_NAMING.requirePrefix),
  ticketPattern: z
    .string()
    .min(1)
    .refine(isSafeTicketPattern, 'must be a valid safe ticket pattern')
    .default(DEFAULT_BRANCH_NAMING.ticketPattern),
  allowedPrefixes: z.array(z.string().min(1)).default([...DEFAULT_BRANCH_NAMING.allowedPrefixes]),
  ignorePatterns: z.array(z.string().min(1))
    .refine(
      (patterns) => patterns.every((pattern) => {
        let depth = 0
        for (const char of pattern) {
          if (char === '[') depth++
          else if (char === ']') depth--
          if (depth < 0) return false
        }
        return depth === 0
      }),
      'ignorePatterns contain unmatched brackets (glob uses *, ?, not [...])',
    )
    .default([...DEFAULT_BRANCH_NAMING.ignorePatterns]),
})

const configSchema = z.object({
  protectedBranches: z.array(z.string()).default([...DEFAULT_CONFIG.protectedBranches]),
  staleDays: z.number().int().min(1).default(DEFAULT_CONFIG.staleDays),
  dryRun: z.boolean().default(DEFAULT_CONFIG.dryRun),
  aggressive: z.boolean().default(DEFAULT_CONFIG.aggressive),
  skipConfirmation: z.boolean().default(DEFAULT_CONFIG.skipConfirmation),
  verbose: z.boolean().default(DEFAULT_CONFIG.verbose),
  json: z.boolean().default(DEFAULT_CONFIG.json),
  schedule: scheduleSchema.optional(),
  branchNaming: branchNamingSchema.default(cloneDefaultBranchNaming),
})

function createDefaultConfig(): BroomConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    schedule: undefined,
  }
}

function findConfigFile(startDir: string): string | null {
  let current = startDir
  while (true) {
    const candidate = join(current, '.gitbroomrc')
    if (existsSync(candidate)) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function formatConfigError(error: unknown): string {
  if (error instanceof SyntaxError) return error.message
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
  }
  return errorMessage(error)
}

function parseConfigFile(path: string): Partial<BroomConfig> {
  try {
    const raw = readFileSync(path, 'utf-8')
    const parsed = JSON.parse(raw)
    return configSchema.partial().parse(parsed)
  } catch (error) {
    logger.warn(`Ignoring invalid config file at ${path}: ${formatConfigError(error)}`)
    return {}
  }
}

function definedEntries(overrides: Partial<BroomConfig>): Partial<BroomConfig> {
  return Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as Partial<BroomConfig>
}

export function resolveConfig(cwd: string, cliOverrides: Partial<BroomConfig>): BroomConfig {
  const configFile = findConfigFile(cwd)
  const fileConfig = configFile ? parseConfigFile(configFile) : {}

  return {
    ...createDefaultConfig(),
    ...fileConfig,
    ...definedEntries(cliOverrides),
  }
}
