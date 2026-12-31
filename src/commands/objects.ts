import {
  DANGLING_OBJECT_TYPES,
  type BroomConfig,
  type DanglingObjectType,
  type ObjectsReport,
} from '../types/index.js'
import { findMissingObjects, getDanglingObjectsResult } from '../core/git.js'
import { errorMessage } from '../utils/errors.js'
import { logger } from '../utils/logger.js'
import { confirmAction, dryRunWarning, requireYesForJsonMutation } from '../core/safety.js'
import { runGarbageCollection } from '../core/gc.js'

type PruneOutcome = 'declined' | 'gc-failed' | 'verify-failed' | 'pruned'

async function pruneDanglingObjects(
  config: BroomConfig,
  report: ObjectsReport,
  cwd?: string,
): Promise<PruneOutcome> {
  const confirmed = await confirmAction(
    `Prune dangling objects unreachable for longer than gc.pruneExpire (Git default: 2 weeks)? ${report.total} dangling objects found.`,
    config.skipConfirmation,
  )
  if (!confirmed) return 'declined'

  report.gcError = await runGarbageCollection(config, cwd)
  if (report.gcError) return 'gc-failed'

  try {
    // gc cannot remove objects still held by reflogs, so count what actually survived.
    const after = await getDanglingObjectsResult(cwd)
    if (after.error !== undefined) throw new Error(after.error)
    const remainingHashes = new Set(after.objects.map(({ hash }) => hash))
    report.remaining = after.objects.length
    // A hash can leave the unreachable list without being deleted (e.g. restored to a ref during confirmation),
    // so confirm the object is gone before counting it as removed.
    const candidates = report.objects.map(({ hash }) => hash).filter((hash) => !remainingHashes.has(hash))
    const missing = await findMissingObjects(candidates, cwd)
    report.removed = candidates.filter((hash) => missing.has(hash)).length
  } catch (error) {
    report.postPruneError = errorMessage(error)
    process.exitCode = 1
    return 'verify-failed'
  }
  report.pruned = (report.removed ?? 0) > 0
  return 'pruned'
}

function renderPruneOutcome(report: ObjectsReport, outcome: PruneOutcome): void {
  if (outcome === 'verify-failed') {
    const countLabel = report.remaining === undefined ? 'remaining' : 'removed'
    logger.error(
      `Pruning ran, but the ${countLabel} object count could not be verified: ${report.postPruneError}`,
    )
    return
  }
  if (outcome === 'declined') {
    logger.info('Aborted.')
    return
  }
  if (outcome === 'gc-failed') return

  if (report.pruned) {
    logger.success(`Pruned ${report.removed ?? 0} dangling objects.`)
  } else {
    logger.info('No dangling objects were removed.')
  }
  if ((report.remaining ?? 0) > 0) {
    logger.info(
      `${report.remaining} objects remain after garbage collection. Reflog-held objects can be removed with 'git reflog expire --expire-unreachable=now --all' followed by 'git gc --prune=now' (this makes history unrecoverable).`,
    )
  }
}

export async function objectsCommand(
  config: BroomConfig,
  options: { prune?: boolean },
  cwd?: string,
) : Promise<ObjectsReport> {
  const { objects, error: fsckError } = await getDanglingObjectsResult(cwd)

  const report: ObjectsReport = {
    pruneRequested: Boolean(options.prune),
    dryRun: config.dryRun,
    total: objects.length,
    byType: Object.fromEntries(
      DANGLING_OBJECT_TYPES.map((type) => [type, 0]),
    ) as Record<DanglingObjectType, number>,
    objects,
    pruned: false,
  }

  for (const obj of objects) report.byType[obj.type]++

  const finish = (renderHuman?: () => void): ObjectsReport => {
    if (config.json) logger.json(report)
    else renderHuman?.()
    return report
  }

  if (fsckError !== undefined) {
    report.fsckError = fsckError
    process.exitCode = 1
    return finish(() => logger.error(`Could not check for dangling objects: ${fsckError}`))
  }

  if (objects.length === 0) {
    return finish(() => logger.success('No dangling objects found.'))
  }

  if (config.json) {
    if (options.prune && !config.dryRun) {
      if (!requireYesForJsonMutation(config, 'object prune runs', report)) return report

      await pruneDanglingObjects(config, report, cwd)
    }

    return finish()
  }

  logger.header(`Dangling Objects (${objects.length})`)

  const rows = [
    ['TYPE', 'COUNT'],
    ...DANGLING_OBJECT_TYPES.map((type) => [`${type}s`, String(report.byType[type])]),
  ]
  logger.table(rows)
  console.log()

  if (options.prune) {
    if (config.dryRun) {
      dryRunWarning()
      logger.info(
        `Would prune up to ${objects.length} dangling objects (objects referenced by reflog entries are kept only while those entries have not expired).`,
      )
      return report
    }

    const outcome = await pruneDanglingObjects(config, report, cwd)
    renderPruneOutcome(report, outcome)
  } else {
    logger.info('Use --prune to remove dangling objects.')
  }

  return report
}
