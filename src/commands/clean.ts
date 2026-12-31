import type { BroomConfig, CleanResult, CleanupReason, GitBranch } from '../types/index.js'
import {
  getUpstreamSyncedBranches,
  getRemotes,
  deleteBranch,
  pruneRemote,
  getGitDirSize,
} from '../core/git.js'
import { filterDeletableMerged, loadCleanupState } from '../core/classify.js'
import {
  filterSafeToDelete,
  confirmAction,
  dryRunWarning,
  requireYesForJsonMutation,
} from '../core/safety.js'
import { runGarbageCollection } from '../core/gc.js'
import { logger, humanLog } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { escapeControlChars, pluralize } from '../utils/text.js'

type CleanupCandidate = { branch: GitBranch; reason: CleanupReason }
type CleanupPlan = Awaited<ReturnType<typeof buildCleanupPlan>>

async function buildCleanupPlan(config: BroomConfig, cwd?: string, allowFetch = false) {
  const { currentBranch, mergedNames, staleNames, classified, worktreeBranches } =
    await loadCleanupState(config, cwd)
  const remotes = await getRemotes(cwd)

  const mergedBranches = classified.merged
  const staleOnly = classified.stale
  const { synced: syncedNames, unverified: unverifiedNames } =
    staleOnly.length > 0
      ? await getUpstreamSyncedBranches(cwd, { allowFetch, knownRemotes: remotes })
      : { synced: new Set<string>(), unverified: new Set<string>() }
  // Stale branches are only deletable when no commit would be lost: fully pushed to upstream.
  const staleSynced = staleOnly.filter((b) => syncedNames.has(b.name))
  const staleUnmerged = staleOnly.filter((b) => !syncedNames.has(b.name))
  const mergedResult = filterDeletableMerged(
    mergedBranches,
    { currentBranch, worktreeBranches },
    config,
  )
  const staleResult = filterSafeToDelete(staleSynced, currentBranch, config, worktreeBranches)
  const safeCandidates: CleanupCandidate[] = [
    ...mergedResult.safe.map((branch) => ({ branch, reason: 'merged' as const })),
    ...staleResult.safe.map((branch) => ({ branch, reason: 'stale' as const })),
  ]
  const skipped = [...mergedResult.skipped, ...staleResult.skipped]
  // Dry-run cannot fetch, so a remote tip missing locally may still be synced by a real run.
  skipped.push(
    ...staleUnmerged.map((b) =>
      unverifiedNames.has(b.name) ? `${b.name} (unverified remote tip)` : `${b.name} (unmerged)`,
    ),
  )
  // Protected branches are excluded from classification, so report the ones that would otherwise have been cleaned.
  skipped.push(
    ...classified.protected
      .filter((b) => mergedNames.has(b.name) || staleNames.has(b.name))
      .map((b) => `${b.name} (protected)`),
  )

  return { currentBranch, remotes, safe: safeCandidates, skipped }
}

function toCandidateBranches(safe: CleanupCandidate[]): CleanResult['candidateBranches'] {
  return safe.map(({ branch, reason }) => ({ name: branch.name, reason }))
}

function applyPlanToResult(
  result: CleanResult,
  plan: Pick<CleanupPlan, 'currentBranch' | 'remotes'> & {
    safe: CleanupCandidate[]
    skipped: string[]
  },
) {
  result.currentBranch = plan.currentBranch
  result.remotes = plan.remotes
  result.candidateBranches = toCandidateBranches(plan.safe)
  result.skippedBranches = plan.skipped
}

function printCleanupPlan(config: BroomConfig, plan: CleanupPlan) {
  const out = humanLog(config)
  out.header('Git Broom Cleanup')
  if (config.dryRun && !config.json) {
    dryRunWarning()
  }

  out.info(`Found ${plan.safe.length} branches to clean:`)
  for (const { branch, reason: rawReason } of plan.safe) {
    const reason = rawReason === 'merged' ? 'merged' : `stale (>${config.staleDays}d)`
    out.info(`  - ${branch.name} (${reason})`)
  }
  if (plan.skipped.length > 0) {
    out.info(`Skipped ${plan.skipped.length} branches:`)
    for (const skippedBranch of plan.skipped) out.info(`  - ${skippedBranch}`)
  }
}

interface PerItemOps<T> {
  dryRunMessage: (item: T) => string
  run: (item: T) => Promise<void>
  onSuccess: (item: T) => void
  successMessage: (item: T) => string
  onFailure: (item: T, message: string) => void
  failureMessage: (item: T, message: string) => string
}

async function runPerItem<T>(items: T[], config: BroomConfig, ops: PerItemOps<T>) {
  const out = humanLog(config)
  for (const item of items) {
    if (config.dryRun) {
      out.info(ops.dryRunMessage(item))
      continue
    }
    try {
      await ops.run(item)
      ops.onSuccess(item)
      out.success(ops.successMessage(item))
    } catch (error) {
      const message = errorMessage(error)
      ops.onFailure(item, message)
      process.exitCode = 1
      out.error(ops.failureMessage(item, message))
    }
  }
}

async function deleteCandidates(
  candidates: GitBranch[],
  config: BroomConfig,
  result: CleanResult,
  cwd?: string,
) {
  await runPerItem(candidates, config, {
    dryRunMessage: (branch) => `[dry-run] Would delete: ${branch.name}`,
    run: (branch) => {
      // Fail closed: without the planned tip SHA the deletion cannot be verified.
      if (!branch.tipSha) throw new Error('missing planned tip SHA')
      return deleteBranch(branch.name, branch.tipSha, cwd)
    },
    onSuccess: (branch) => result.deletedBranches.push(branch.name),
    successMessage: (branch) => `Deleted: ${branch.name}`,
    onFailure: (branch, message) =>
      result.failedBranches.push({ name: branch.name, error: message }),
    failureMessage: (branch, message) => `Failed to delete ${branch.name}: ${message}`,
  })
}

async function pruneRemotes(
  remotes: CleanupPlan['remotes'],
  config: BroomConfig,
  result: CleanResult,
  cwd?: string,
) {
  await runPerItem(remotes, config, {
    dryRunMessage: (remote) => `[dry-run] Would prune remote: ${escapeControlChars(remote)}`,
    run: (remote) => pruneRemote(remote, cwd),
    onSuccess: (remote) => result.prunedRemotes.push(remote),
    successMessage: (remote) => `Pruned remote: ${escapeControlChars(remote)}`,
    onFailure: (remote, message) => result.failedRemotes.push({ remote, error: message }),
    failureMessage: (remote, message) =>
      `Failed to prune remote ${escapeControlChars(remote)}: ${escapeControlChars(message)}`,
  })
}

// Fetching is deferred until the run is confirmed so declined or refused runs make no network calls.
// Only branches the user approved may be deleted; anything the fresh plan adds is reported, not deleted.
async function planConfirmedRun(
  config: BroomConfig,
  cwd: string | undefined,
  approvedNames: Set<string>,
) {
  const executed = await buildCleanupPlan(config, cwd, true)
  const notApproved = executed.safe
    .filter((c) => !approvedNames.has(c.branch.name))
    .map((c) => `${c.branch.name} (not in confirmed plan)`)
  return {
    currentBranch: executed.currentBranch,
    remotes: executed.remotes,
    safe: executed.safe.filter((c) => approvedNames.has(c.branch.name)),
    skipped: [...executed.skipped, ...notApproved],
  }
}

function confirmCleanRun(plan: CleanupPlan, config: BroomConfig): Promise<boolean> {
  const message =
    plan.safe.length > 0
      ? `Delete ${plan.safe.length} branches, prune remotes, and run garbage collection?`
      : 'Prune remotes and run garbage collection?'
  return confirmAction(message, config.skipConfirmation)
}

function renderCleanSummary(
  config: BroomConfig,
  result: CleanResult,
  runPlan: Pick<CleanupPlan, 'safe' | 'remotes'>,
) {
  const out = humanLog(config)
  if (config.json) {
    logger.json(result)
  } else if (config.dryRun) {
    out.info(
      `[dry-run] Would clean ${runPlan.safe.length} ${pluralize(runPlan.safe.length, 'branch', 'branches')}, prune ${runPlan.remotes.length} ${pluralize(runPlan.remotes.length, 'remote', 'remotes')} (no changes made)`,
    )
  } else {
    out.summary(
      result.deletedBranches.length,
      result.spaceReclaimed,
      result.failedBranches.length + result.failedRemotes.length + (result.gcError ? 1 : 0),
    )
  }
}

export async function cleanCommand(config: BroomConfig, cwd?: string): Promise<CleanResult> {
  const beforeSize = await getGitDirSize(cwd)
  const plan = await buildCleanupPlan(config, cwd)
  const result: CleanResult = {
    dryRun: config.dryRun,
    aggressive: config.aggressive,
    staleDays: config.staleDays,
    currentBranch: null,
    candidateBranches: [],
    skippedBranches: [],
    deletedBranches: [],
    failedBranches: [],
    remotes: [],
    prunedRemotes: [],
    failedRemotes: [],
    garbageCollectionRun: false,
    beforeSize,
    afterSize: beforeSize,
    spaceReclaimed: 0,
  }
  applyPlanToResult(result, plan)

  const mutatingRun = !config.dryRun

  printCleanupPlan(config, plan)

  if (mutatingRun && !requireYesForJsonMutation(config, 'clean runs', result)) {
    return result
  }

  const out = humanLog(config)
  if (mutatingRun && !(await confirmCleanRun(plan, config))) {
    out.info('Aborted.')
    return result
  }

  const runPlan = mutatingRun
    ? await planConfirmedRun(config, cwd, new Set(plan.safe.map((c) => c.branch.name)))
    : plan
  applyPlanToResult(result, runPlan)
  const { safe } = runPlan

  if (safe.length > 0) {
    await deleteCandidates(
      safe.map((c) => c.branch),
      config,
      result,
      cwd,
    )
  }

  await pruneRemotes(runPlan.remotes, config, result, cwd)

  if (!config.dryRun) {
    result.gcError = await runGarbageCollection(config, cwd)
    if (!result.gcError) result.garbageCollectionRun = true
  } else {
    out.info('[dry-run] Would run garbage collection')
  }

  result.afterSize = await getGitDirSize(cwd)
  result.spaceReclaimed = Math.max(0, beforeSize - result.afterSize)

  renderCleanSummary(config, result, runPlan)

  return result
}
