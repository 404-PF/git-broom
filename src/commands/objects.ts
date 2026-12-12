import {
  DANGLING_OBJECT_TYPES,
  type BroomConfig,
  type DanglingObjectType,
  type ObjectsReport,
} from '../types/index.js'
import { getDanglingObjectsResult, garbageCollect } from '../core/git.js'
import { logger, humanLog } from '../utils/logger.js'
import { confirmAction, dryRunWarning, requireYesForJsonMutation } from '../core/safety.js'
import { errorMessage } from '../utils/errors.js'

async function pruneDanglingObjects(
  config: BroomConfig,
  report: ObjectsReport,
  cwd?: string,
): Promise<boolean> {
  const confirmed = await confirmAction(
    `Prune ${report.total} dangling objects?`,
    config.skipConfirmation,
  )
  if (!confirmed) return false

  humanLog(config).info('Running garbage collection...')
  try {
    await garbageCollect(config.aggressive, cwd, { pruneNow: true })
  } catch (error) {
    report.gcError = errorMessage(error)
    process.exitCode = 1
    humanLog(config).error(`Garbage collection failed: ${report.gcError}`)
    return false
  }
  return true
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
      if (!requireYesForJsonMutation(config, 'object prune runs')) return report

      report.pruned = await pruneDanglingObjects(config, report, cwd)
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
      logger.info(`Would prune ${objects.length} dangling objects.`)
      return report
    }

    if (!(await pruneDanglingObjects(config, report, cwd))) {
      if (!report.gcError) logger.info('Aborted.')
      return report
    }

    report.pruned = true
    logger.success('Dangling objects pruned.')
  } else {
    logger.info('Use --prune to remove dangling objects.')
  }

  return report
}
