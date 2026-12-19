import { z } from 'zod'
import { readFileSync, existsSync, realpathSync } from 'fs'
import { join, dirname, resolve } from 'path'
import { homedir } from 'os'
import { logger } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { isPathInside } from '../utils/fs.js'
import { isValidStaleDays, STALE_DAYS_MESSAGE } from '../utils/stale-days.js'
import { SCHEDULE_INTERVALS, type BranchNamingConfig, type BroomConfig } from '../types/index.js'
import { BUILT_IN_PROTECTED_BRANCHES } from './safety.js'

export const DEFAULT_BRANCH_NAMING: BranchNamingConfig = {
  requireTicket: true,
  requirePrefix: true,
  ticketPattern: '[A-Z]+-\\d+',
  allowedPrefixes: ['feature', 'fix', 'bugfix', 'chore', 'docs', 'refactor', 'test'],
  ignorePatterns: [],
}

const DEFAULT_CONFIG: Omit<BroomConfig, 'schedule'> = {
  protectedBranches: [...BUILT_IN_PROTECTED_BRANCHES],
  staleDays: 90,
  dryRun: false,
  aggressive: false,
  skipConfirmation: false,
  verbose: false,
  json: false,
  branchNaming: DEFAULT_BRANCH_NAMING,
}

const MAX_QUANTIFIER_BOUND = 100

type TicketPatternToken =
  | { type: 'atom'; kind: 'literal' | 'escape' | 'class' | 'dot'; broad: boolean; text: string }
  | { type: 'hyphen'; escaped: boolean }
  | { type: 'quantifier'; text: string; min: number; max: number | null }

// Returns true when a class item list could match '-' (literal or inside a range).
function itemsMayMatchHyphen(items: string[]): boolean {
  for (let i = 0; i < items.length; ) {
    const atom = items[i]
    if (items[i + 1] === '-' && i + 2 < items.length) {
      const high = items[i + 2]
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

// Reads the character class opening at `start` in one linear pass. A class is broad when it
// may match '-', contains an escape other than \d, or contains a negated '[^' item.
function readCharacterClass(value: string, start: number): { end: number; broad: boolean } | null {
  let broad = value[start + 1] === '^'
  const items: string[] = []
  for (let index = start + 1; index < value.length; index++) {
    const character = value[index]
    if (character === ']') return { end: index, broad: broad || itemsMayMatchHyphen(items) }
    if (character === '\\') {
      const escape = value.slice(index, index + 2)
      if (escape.length < 2) return null
      if (escape !== '\\d') broad = true
      items.push(escape)
      index++
      continue
    }
    // A '[' inside a class is literal (the first ']' closes it), but a negated nested class is broad.
    if (character === '[' && value[index + 1] === '^') broad = true
    items.push(character)
  }
  return null
}

// `{n}` yields max = n, `{n,}` yields null (unbounded), `{n,m}` yields m.
function parseBraceMax(bounds: RegExpExecArray): number | null {
  if (bounds[2] === undefined) return Number(bounds[1])
  if (bounds[2] === '') return null
  return Number(bounds[2])
}

// Splits a ticket pattern into atoms, hyphens and quantifiers. Returns null for any
// syntax outside the supported subset.
function tokenizeTicketPattern(value: string): TicketPatternToken[] | null {
  const tokens: TicketPatternToken[] = []
  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (character === '\\') {
      const escape = value[index + 1]
      if (escape === undefined) return null
      index++
      tokens.push(
        escape === '-'
          ? { type: 'hyphen', escaped: true }
          : { type: 'atom', kind: 'escape', broad: escape !== 'd', text: `\\${escape}` }
      )
    } else if (character === '[') {
      const characterClass = readCharacterClass(value, index)
      if (!characterClass) return null
      tokens.push({
        type: 'atom',
        kind: 'class',
        broad: characterClass.broad,
        text: value.slice(index, characterClass.end + 1),
      })
      index = characterClass.end
    } else if (character === '.') {
      tokens.push({ type: 'atom', kind: 'dot', broad: true, text: '.' })
    } else if (character === '-') {
      tokens.push({ type: 'hyphen', escaped: false })
    } else if (character === '*' || character === '+' || character === '?') {
      tokens.push({
        type: 'quantifier',
        text: character,
        min: character === '+' ? 1 : 0,
        max: character === '?' ? 1 : null,
      })
    } else if (character === '{') {
      const end = value.indexOf('}', index + 1)
      const bounds = end === -1 ? null : /^(\d+)(?:,(\d*))?$/.exec(value.slice(index + 1, end))
      if (!bounds || [bounds[1], bounds[2]].some((bound) => Number(bound) > MAX_QUANTIFIER_BOUND)) {
        return null
      }
      tokens.push({
        type: 'quantifier',
        text: '{}',
        min: Number(bounds[1]),
        max: parseBraceMax(bounds),
      })
      index = end
    } else {
      tokens.push({ type: 'atom', kind: 'literal', broad: false, text: character })
    }
  }
  return tokens
}

type AtomToken = Extract<TicketPatternToken, { type: 'atom' }>

interface AmbiguityScanState {
  hasUnboundedQuantifier: boolean
  hasLiteralHyphenSinceUnbounded: boolean
  previousAtomIsHyphen: boolean
  hasHyphenMatchingAtomSinceUnbounded: boolean
  lastAtom: AtomToken | null
  atomBeforeUnbounded: AtomToken | null
}

function hasAmbiguousUnboundedQuantifiers(tokens: TicketPatternToken[]): boolean {
  const state: AmbiguityScanState = {
    hasUnboundedQuantifier: false,
    hasLiteralHyphenSinceUnbounded: false,
    previousAtomIsHyphen: false,
    hasHyphenMatchingAtomSinceUnbounded: false,
    lastAtom: null,
    atomBeforeUnbounded: null,
  }

  for (const token of tokens) {
    if (token.type === 'hyphen') {
      applyHyphen(state, token)
    } else if (token.type === 'atom') {
      applyAtom(state, token)
    } else if (token.max === null) {
      if (isAmbiguousUnboundedQuantifier(state)) return true
      applyUnboundedQuantifier(state)
    } else if (token.text === '?') {
      applyBoundedQuantifier(state)
    }
  }

  return false
}

function applyHyphen(
  state: AmbiguityScanState,
  token: Extract<TicketPatternToken, { type: 'hyphen' }>,
): void {
  if (!token.escaped) state.hasLiteralHyphenSinceUnbounded = true
  state.previousAtomIsHyphen = true
}

function applyAtom(state: AmbiguityScanState, token: AtomToken): void {
  state.hasHyphenMatchingAtomSinceUnbounded ||= atomMayMatchHyphen(token)
  state.previousAtomIsHyphen = false
  state.lastAtom = token
}

// A literal hyphen only separates two unbounded quantifiers when no atom can consume it.
function atomMayMatchHyphen(atom: AtomToken): boolean {
  if (atom.kind === 'literal') return atom.text === '-'
  const characters = asciiCharacterSet(atom)
  return characters === null || characters.has('-')
}

// Two unbounded quantifiers only conflict when their atoms can match the same text.
function isAmbiguousUnboundedQuantifier(state: AmbiguityScanState): boolean {
  if (state.previousAtomIsHyphen) return true
  return (
    state.hasUnboundedQuantifier &&
    (!state.hasLiteralHyphenSinceUnbounded ||
      state.hasHyphenMatchingAtomSinceUnbounded ||
      (state.atomBeforeUnbounded !== null && atomMayMatchHyphen(state.atomBeforeUnbounded))) &&
    atomsMayOverlap(state.atomBeforeUnbounded, state.lastAtom)
  )
}

function applyUnboundedQuantifier(state: AmbiguityScanState): void {
  state.hasUnboundedQuantifier = true
  state.hasLiteralHyphenSinceUnbounded = false
  state.hasHyphenMatchingAtomSinceUnbounded = false
  state.previousAtomIsHyphen = false
  state.atomBeforeUnbounded = state.lastAtom
}

// Bounded braces leave the hyphen state untouched; only '?' clears it.
function applyBoundedQuantifier(state: AmbiguityScanState): void {
  state.previousAtomIsHyphen = false
}

// Conservative: atoms are only disjoint when their ASCII character sets are provably disjoint.
function atomsMayOverlap(
  first: Extract<TicketPatternToken, { type: 'atom' }> | null,
  second: Extract<TicketPatternToken, { type: 'atom' }> | null,
): boolean {
  if (!first || !second) return true
  if (first.broad || second.broad || first.text === second.text) return true
  const firstChars = asciiCharacterSet(first)
  const secondChars = asciiCharacterSet(second)
  if (!firstChars || !secondChars) return true
  for (const character of firstChars) {
    if (secondChars.has(character)) return true
  }
  return false
}

// Returns null when the atom may match non-ASCII text, since only ASCII is enumerated.
function asciiCharacterSet(
  atom: Extract<TicketPatternToken, { type: 'atom' }>,
): Set<string> | null {
  if (/[^\x00-\x7f]/.test(atom.text)) return null
  if (atom.kind === 'literal') return new Set([atom.text])
  // Multi-character escapes such as \x2d, \u002d or \055 are not single characters.
  // Zero-width \b and \B match no character, so they are treated as the empty set.
  if (atom.kind === 'escape' && !/^\\([bBdDwWsS]|[^a-zA-Z0-9])$/.test(atom.text)) return null
  let matcher: RegExp
  try {
    matcher = new RegExp(`^${atom.text}$`)
  } catch {
    return null
  }
  const characters = new Set<string>()
  for (let code = 0; code < 128; code++) {
    const character = String.fromCharCode(code)
    if (matcher.test(character)) characters.add(character)
  }
  return characters
}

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

  const tokens = tokenizeTicketPattern(value)
  if (!tokens || hasAmbiguousUnboundedQuantifiers(tokens)) return false

  return tokens.filter((token) => token.type === 'quantifier').length <= 2
}

function hasBalancedBrackets(pattern: string): boolean {
  let depth = 0
  for (const char of pattern) {
    if (char === '[') depth++
    else if (char === ']') depth--
    if (depth < 0) return false
  }
  return depth === 0
}

function cloneDefaultBranchNaming(): BranchNamingConfig {
  return structuredClone(DEFAULT_BRANCH_NAMING)
}

const scheduleSchema = z.object({
  interval: z.enum(SCHEDULE_INTERVALS),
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
      (patterns) => patterns.every(hasBalancedBrackets),
      'ignorePatterns contain unmatched brackets (glob uses *, ?, not [...])',
    )
    .default([...DEFAULT_BRANCH_NAMING.ignorePatterns]),
})

const configSchema = z.object({
  protectedBranches: z.array(z.string()).default([...BUILT_IN_PROTECTED_BRANCHES]),
  staleDays: z
    .number()
    .int()
    .pipe(z.number().refine(isValidStaleDays, STALE_DAYS_MESSAGE))
    .default(DEFAULT_CONFIG.staleDays),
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

// Returns the nearest directory (starting at startDir) containing `name`, or null.
function findAncestorContaining(startDir: string, name: string): string | null {
  let current = canonicalPath(startDir)
  while (true) {
    if (existsSync(join(current, name))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function findConfigFile(startDir: string): string | null {
  const dir = findAncestorContaining(startDir, '.gitbroomrc')
  return dir === null ? null : join(dir, '.gitbroomrc')
}

function formatConfigError(error: unknown): string {
  if (error instanceof SyntaxError) return error.message
  if (error instanceof z.ZodError) {
    return error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`).join('; ')
  }
  return errorMessage(error)
}

function issueDetails(prefix: string, issues: z.ZodIssue[]): string[] {
  return issues.map((issue) => `${[prefix, ...issue.path].join('.')}: ${issue.message}`)
}

function warnInvalidConfig(configPath: string, details: string[]): void {
  logger.warnStderr(`Ignoring invalid config file at ${configPath}: ${details.join('; ')}`)
}

// Parses one field; `details` is non-empty only when validation failed.
function validateField(
  schema: z.ZodType,
  value: unknown,
  path: string,
): { data: unknown; details: string[] } {
  const result = schema.safeParse(value)
  if (result.success) return { data: result.data, details: [] }
  return { data: undefined, details: issueDetails(path, result.error.issues) }
}

// Returns the valid fields in `data` and collects issue details for the invalid ones.
function validateFields(
  shape: Record<string, z.ZodType>,
  value: Record<string, unknown>,
  keyPrefix: string,
): { data: Record<string, unknown>; details: string[] } {
  const data: Record<string, unknown> = {}
  const details: string[] = []
  for (const [key, schema] of Object.entries(shape)) {
    const fieldPath = keyPrefix ? `${keyPrefix}.${key}` : key
    const field = validateField(schema, value[key], fieldPath)
    if (field.details.length === 0) {
      data[key] = field.data
    } else {
      details.push(...field.details)
    }
  }
  return { data, details }
}

// Each subfield falls back to its own default so valid siblings are kept.
function parseBranchNaming(value: unknown, configPath: string): BranchNamingConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    warnInvalidConfig(configPath, ['branchNaming: expected an object'])
    return undefined
  }

  const { data, details } = validateFields(
    branchNamingSchema.shape,
    value as Record<string, unknown>,
    'branchNaming',
  )
  if (details.length > 0) warnInvalidConfig(configPath, details)
  return branchNamingSchema.parse(data) as BranchNamingConfig
}

function parseConfigFile(path: string): Partial<BroomConfig> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'))
  } catch (error) {
    warnInvalidConfig(path, [formatConfigError(error)])
    return {}
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    warnInvalidConfig(path, ['root: expected an object'])
    return {}
  }

  // Validate each key independently so one invalid field only drops itself, not the whole file.
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    if (!Object.hasOwn(configSchema.shape, key)) continue
    if (key === 'branchNaming') {
      const naming = parseBranchNaming(value, path)
      if (naming !== undefined) result[key] = naming
      continue
    }
    const field = validateField(
      configSchema.shape[key as keyof typeof configSchema.shape],
      value,
      key,
    )
    if (field.details.length > 0) {
      warnInvalidConfig(path, field.details)
    } else {
      result[key] = field.data
    }
  }
  return result as Partial<BroomConfig>
}

function definedEntries(overrides: Partial<BroomConfig>): Partial<BroomConfig> {
  return Object.fromEntries(
    Object.entries(overrides).filter(([, value]) => value !== undefined),
  ) as Partial<BroomConfig>
}

// Repository-supplied files must not be able to enable live mutation or skip prompts;
// these settings are only honored from explicit CLI flags.
const CLI_ONLY_SAFETY_KEYS = ['dryRun', 'skipConfirmation'] as const
// `aggressive` is also CLI-only when set in a repo-local file, but a user's home-level
// .gitbroomrc is trusted and may still set it.
const REPO_LOCAL_CLI_ONLY_KEYS = ['aggressive'] as const

// Symlinks are resolved so that lexical ancestry matches the real filesystem layout.
function canonicalPath(path: string): string {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

function isHomeLevelConfig(configFile: string, repoDir: string): boolean {
  const home = canonicalPath(homedir())
  const configDir = canonicalPath(dirname(configFile))
  // A filesystem root is an ancestor of every path, so it must never count as home-level.
  if (dirname(configDir) === configDir) return false
  if (home === configDir) return true
  // Any config inside the target repository is repo-local, even when the repo lives under $HOME.
  const repo = canonicalPath(repoDir)
  if (configDir === repo || isPathInside(repo, configDir)) return false
  return isPathInside(home, configDir)
}

// Falls back to startDir when no enclosing repository is found.
function findRepoRoot(startDir: string): string {
  return findAncestorContaining(startDir, '.git') ?? canonicalPath(startDir)
}

function findHomeConfigFile(): string | null {
  const candidate = join(canonicalPath(homedir()), '.gitbroomrc')
  return existsSync(candidate) ? candidate : null
}

function loadConfigFile(configFile: string, repoDir: string): Partial<BroomConfig> {
  const fileConfig = parseConfigFile(configFile)
  const keysToIgnore = isHomeLevelConfig(configFile, repoDir)
    ? CLI_ONLY_SAFETY_KEYS
    : [...CLI_ONLY_SAFETY_KEYS, ...REPO_LOCAL_CLI_ONLY_KEYS]

  for (const key of keysToIgnore) {
    if (fileConfig[key] === undefined) continue
    logger.warnStderr(`Ignoring "${key}" in ${configFile}: set it with a CLI flag instead`)
    delete fileConfig[key]
  }
  return fileConfig
}

function configPathKey(configFile: string): string {
  const absolute = resolve(configFile)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

// Only the selected config file supplies settings. The home-level file additionally
// contributes protectedBranches, which are unioned so user protections apply in any repo.
export function resolveConfig(cwd: string, cliOverrides: Partial<BroomConfig>): BroomConfig {
  const homeFile = findHomeConfigFile()
  const repoRoot = findRepoRoot(cwd)
  const selectedFile = findConfigFile(cwd) ?? homeFile
  const { protectedBranches: selectedProtected, ...fileConfig } = selectedFile
    ? loadConfigFile(selectedFile, repoRoot)
    : {}

  const homeProtected =
    homeFile !== null && (selectedFile === null || configPathKey(homeFile) !== configPathKey(selectedFile))
      ? loadConfigFile(homeFile, repoRoot).protectedBranches
      : undefined

  const protectedSources = [selectedProtected, homeProtected].filter(
    (source): source is string[] => source !== undefined,
  )

  return {
    ...createDefaultConfig(),
    ...fileConfig,
    ...(protectedSources.length > 0 ? { protectedBranches: [...new Set(protectedSources.flat())] } : {}),
    ...definedEntries(cliOverrides),
  }
}
