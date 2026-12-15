import { confirm } from '@inquirer/prompts'
import type { BroomConfig, GitBranch } from '../types/index.js'
import { logger, humanLog } from '../utils/logger.js'
import { matchesGlob } from '../utils/glob.js'
import { errorMessage } from '../utils/errors.js'
import { garbageCollect } from './git.js'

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
    return await confirm({ message: 'Proceed?' })
  } catch (error) {
    if (error instanceof Error && error.name === 'ExitPromptError') {
      process.exitCode = 130
      return false
    }
    throw error
  }
}

export function requireYesForJsonMutation(config: BroomConfig, subject: string): boolean {
  if (!config.json || config.skipConfirmation) return true
  logger.error(`JSON output for mutating ${subject} requires --yes to keep stdout machine-readable.`)
  process.exitCode = 1
  return false
}

export function dryRunWarning() {
  logger.warn('DRY RUN — no changes will be made. Use --no-dry-run to apply changes.')
}

export async function runGarbageCollection(
  config: BroomConfig,
  cwd?: string,
  pruneNow = false,
): Promise<string | undefined> {
  humanLog(config).info('Running garbage collection...')
  try {
    if (pruneNow) await garbageCollect(config.aggressive, cwd, { pruneNow: true })
    else await garbageCollect(config.aggressive, cwd)
    return undefined
  } catch (error) {
    const message = errorMessage(error)
    process.exitCode = 1
    humanLog(config).error(`Garbage collection failed: ${message}`)
    return message
  }
}
