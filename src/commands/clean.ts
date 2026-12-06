import type { BroomConfig, CleanResult } from '../types/index.js'
import {
  getCurrentBranch,
  getLocalBranches,
  getMergedBranches,
  getStaleBranches,
  getWorktreeBranches,
  getRemotes,
  deleteBranch,
  pruneRemote,
  garbageCollect,
  getGitDirSize,
} from '../core/git.js'
import {
  filterSafeToDelete,
  confirmAction,
  dryRunWarning,
  requireYesForJsonMutation,
} from '../core/safety.js'
import { logger, formatBytes } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'

type CleanupPlan = Awaited<ReturnType<typeof buildCleanupPlan>>

async function buildCleanupPlan(config: BroomConfig, cwd?: string) {
  const currentBranch = await getCurrentBranch(cwd)
  const localBranches = await getLocalBranches(cwd)
  const mergedNames = new Set(await getMergedBranches(cwd))
  const staleBranches = await getStaleBranches(config.staleDays, cwd)
  const worktreeBranches = await getWorktreeBranches(cwd)
  const remotes = await getRemotes(cwd)

  const mergedBranches = localBranches.filter((b) => mergedNames.has(b.name))
  const staleNames = new Set(staleBranches.map((b) => b.name))
  const allCandidates = [
    ...mergedBranches,
    ...localBranches.filter((b) => staleNames.has(b.name) && !mergedNames.has(b.name)),
  ]

  const { safe, skipped } = filterSafeToDelete(allCandidates, currentBranch, config, worktreeBranches)

  return { currentBranch, remotes, mergedNames, safe, skipped }
}

function printCleanupPlan(config: BroomConfig, plan: CleanupPlan, result: CleanResult) {
  if (!config.json) {
    logger.header('Git Broom Cleanup')
    if (config.dryRun) {
      dryRunWarning()
    }
  }

  if (!config.json) {
    logger.info(`Found ${plan.safe.length} branches to clean:`)
    for (const branch of result.candidateBranches) {
      const reason = branch.reason === 'merged' ? 'merged' : `stale (>${config.staleDays}d)`
      logger.info(`  - ${branch.name} (${reason})`)
    }
    if (plan.skipped.length > 0) {
      logger.info(`Skipped ${plan.skipped.length} branches:`)
      for (const skippedBranch of plan.skipped) logger.info(`  - ${skippedBranch}`)
    }
  }
}

async function deleteCandidates(
  candidates: CleanupPlan['safe'],
  config: BroomConfig,
  result: CleanResult,
  cwd?: string,
) {
  for (const branch of candidates) {
    if (config.dryRun) {
      if (!config.json) logger.info(`[dry-run] Would delete: ${branch.name}`)
    } else {
      try {
        await deleteBranch(branch.name, cwd)
        result.deletedBranches.push(branch.name)
        if (!config.json) logger.success(`Deleted: ${branch.name}`)
      } catch (error) {
        const message = errorMessage(error)
        result.failedBranches.push({ name: branch.name, error: message })
        process.exitCode = 1
        if (!config.json) logger.error(`Failed to delete ${branch.name}: ${message}`)
      }
    }
  }
}

async function pruneRemotes(
  remotes: CleanupPlan['remotes'],
  config: BroomConfig,
  result: CleanResult,
  cwd?: string,
) {
  for (const remote of remotes) {
    if (config.dryRun) {
      if (!config.json) logger.info(`[dry-run] Would prune remote: ${remote}`)
    } else {
      try {
        await pruneRemote(remote, cwd)
        result.prunedRemotes.push(remote)
        if (!config.json) logger.success(`Pruned remote: ${remote}`)
      } catch (error) {
        const message = errorMessage(error)
        result.failedRemotes.push({ remote, error: message })
        process.exitCode = 1
        if (!config.json) logger.error(`Failed to prune remote ${remote}: ${message}`)
      }
    }
  }
}

export async function cleanCommand(config: BroomConfig, cwd?: string): Promise<CleanResult> {
  const beforeSize = await getGitDirSize(cwd)
  const plan = await buildCleanupPlan(config, cwd)
  const { currentBranch, remotes, mergedNames, safe, skipped } = plan

  const result: CleanResult = {
    dryRun: config.dryRun,
    aggressive: config.aggressive,
    staleDays: config.staleDays,
    currentBranch,
    candidateBranches: safe.map((branch) => ({
      name: branch.name,
      reason: mergedNames.has(branch.name) ? 'merged' : 'stale',
    })),
    skippedBranches: skipped,
    deletedBranches: [],
    failedBranches: [],
    remotes,
    prunedRemotes: [],
    failedRemotes: [],
    garbageCollectionRun: false,
    beforeSize,
    afterSize: beforeSize,
    spaceReclaimed: 0,
  }

  const mutatingRun = !config.dryRun

  printCleanupPlan(config, plan, result)

  if (mutatingRun && !requireYesForJsonMutation(config, 'clean runs')) {
    return result
  }

  if (mutatingRun) {
    const message =
      safe.length > 0
        ? `Delete ${safe.length} branches, prune remotes, and run garbage collection?`
        : 'Prune remotes and run garbage collection?'
    const confirmed = await confirmAction(message, config.skipConfirmation)
    if (!confirmed) {
      if (config.json) {
        logger.json(result)
      } else {
        logger.info('Aborted.')
      }
      return result
    }
  }

  if (safe.length > 0) {
    await deleteCandidates(safe, config, result, cwd)
  }

  await pruneRemotes(remotes, config, result, cwd)

  if (!config.dryRun) {
    if (!config.json) logger.info('Running garbage collection...')
    await garbageCollect(config.aggressive, cwd)
    result.garbageCollectionRun = true
  } else {
    if (!config.json) logger.info('[dry-run] Would run garbage collection')
  }

  result.afterSize = await getGitDirSize(cwd)
  result.spaceReclaimed = Math.max(0, beforeSize - result.afterSize)

  if (config.json) {
    logger.json(result)
  } else {
    logger.summary(
      result.deletedBranches.length,
      result.spaceReclaimed,
      result.failedBranches.length + result.failedRemotes.length,
    )
  }

  return result
}
