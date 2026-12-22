import { input } from '@inquirer/prompts'
import type { BroomConfig, GitBranch } from '../types/index.js'
import { logger } from '../utils/logger.js'
import { matchesGlob } from '../utils/glob.js'

export const BUILT_IN_PROTECTED_BRANCHES = ['main', 'master', 'develop', 'release', 'production'] as const

function getAllProtectedPatterns(config: BroomConfig): string[] {
  return [...new Set([...config.protectedBranches, ...BUILT_IN_PROTECTED_BRANCHES])]
}

export function isProtectedBranch(branch: string, config: BroomConfig): boolean {
  return getAllProtectedPatterns(config).some((pattern) =>
    matchesGlob(branch, pattern, { singleCharWildcard: false }),
  )
}

export function filterSafeToDelete(
  branches: GitBranch[],
  currentBranch: string | null,
  config: BroomConfig,
  worktreeBranches: string[] = [],
): { safe: GitBranch[]; skipped: string[] } {
  const safe: GitBranch[] = []
  const skipped: string[] = []
  const inWorktrees = new Set(worktreeBranches)

  for (const branch of branches) {
    if (branch.name === currentBranch) {
      skipped.push(`${branch.name} (currently checked out)`)
      continue
    }
    if (inWorktrees.has(branch.name)) {
      skipped.push(`${branch.name} (checked out in a worktree)`)
      continue
    }
    if (isProtectedBranch(branch.name, config)) {
      skipped.push(`${branch.name} (protected)`)
      continue
    }
    safe.push(branch)
  }

  return { safe, skipped }
}

export async function confirmAction(message: string, skip: boolean): Promise<boolean> {
  if (skip) return true
  logger.info(message)
  try {
    const answer = await input({ message: 'Type y to proceed (Enter to cancel):' })
    return answer.trim().toLowerCase() === 'y'
  } catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') {
      process.exitCode = 130
      return false
    }
    throw error
  }
}

export function requireYesForJsonMutation(
  config: BroomConfig,
  subject: string,
  payload: object,
): boolean {
  if (!config.json || config.skipConfirmation) return true
  const error = `JSON output for mutating ${subject} requires --yes to keep stdout machine-readable.`
  logger.json({ ...payload, error, applied: false })
  logger.error(error)
  process.exitCode = 1
  return false
}

export function dryRunWarning() {
  logger.warn('DRY RUN — no changes will be made. Use --no-dry-run to apply changes.')
}
