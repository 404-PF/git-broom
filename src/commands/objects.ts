import type { BroomConfig, DanglingObject, ObjectsReport } from '../types/index.js'
import { getDanglingObjects, garbageCollect } from '../core/git.js'
import { logger } from '../utils/logger.js'
import { confirmAction, dryRunWarning, requireYesForJsonMutation } from '../core/safety.js'

async function pruneDanglingObjects(
  config: BroomConfig,
  count: number,
  cwd?: string,
): Promise<boolean> {
  const confirmed = await confirmAction(
    `Prune ${count} dangling objects?`,
    config.skipConfirmation,
  )
  if (!confirmed) return false

  if (!config.json) logger.info('Running garbage collection...')
  await garbageCollect(config.aggressive, cwd)
  return true
}

export async function objectsCommand(
  config: BroomConfig,
  options: { prune?: boolean },
  cwd?: string,
) : Promise<ObjectsReport> {
  let objects: DanglingObject[] = []
  let fsckError: string | undefined
  try {
    objects = await getDanglingObjects(cwd)
  } catch (error) {
    fsckError = error instanceof Error ? error.message : String(error)
  }

  const report: ObjectsReport = {
    pruneRequested: Boolean(options.prune),
    dryRun: config.dryRun,
    total: objects.length,
    byType: { commit: 0, tree: 0, blob: 0, tag: 0 },
    objects,
    pruned: false,
  }

  for (const obj of objects) report.byType[obj.type]++

  if (fsckError !== undefined) {
    report.fsckError = fsckError
    process.exitCode = 1
    if (config.json) {
      logger.json(report)
    } else {
      logger.error(`Could not check for dangling objects: ${fsckError}`)
    }
    return report
  }

  if (objects.length === 0) {
    if (config.json) {
      logger.json(report)
    } else {
      logger.success('No dangling objects found.')
    }
    return report
  }

  if (config.json) {
    if (options.prune && !config.dryRun) {
      if (!requireYesForJsonMutation(config, 'object prune runs')) return report

      report.pruned = await pruneDanglingObjects(config, objects.length, cwd)
    }

    logger.json(report)
    return report
  }

  logger.header(`Dangling Objects (${objects.length})`)

  const rows = [
    ['TYPE', 'COUNT'],
    ['commits', String(report.byType.commit)],
    ['trees', String(report.byType.tree)],
    ['blobs', String(report.byType.blob)],
    ['tags', String(report.byType.tag)],
  ]
  logger.table(rows)
  console.log()

  if (options.prune) {
    if (config.dryRun) {
      dryRunWarning()
      logger.info(`Would prune ${objects.length} dangling objects.`)
      return report
    }

    if (!(await pruneDanglingObjects(config, objects.length, cwd))) {
      logger.info('Aborted.')
      return report
    }

    report.pruned = true
    logger.success('Dangling objects pruned.')
  } else {
    logger.info('Use --prune to remove dangling objects.')
  }

  return report
}
