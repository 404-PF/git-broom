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
import { isSafeTicketPattern } from './ticket-pattern.js'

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
  const repoFile = findConfigFile(cwd)
  const selectedFile = repoFile ?? homeFile
  const { protectedBranches: selectedProtected, ...fileConfig } = selectedFile
    ? loadConfigFile(selectedFile, repoRoot)
    : {}

  const homeProtected =
    homeFile !== null && repoFile !== null && configPathKey(homeFile) !== configPathKey(repoFile)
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
