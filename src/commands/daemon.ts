import { appendFileSync, mkdirSync, realpathSync } from 'fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'path'
import type { BroomConfig, CleanResult } from '../types/index.js'
import { logger } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { pathEntryExists } from '../utils/fs.js'
import { cleanCommand } from './clean.js'
import { intervalToMs, startRepeatingTimer } from '../core/schedule.js'

export interface DaemonOptions {
  runOnce?: boolean
}

function formatLogLine(result: CleanResult): string {
  return [
    new Date().toISOString(),
    `dryRun=${result.dryRun}`,
    `deleted=${result.deletedBranches.length}`,
    `failed=${result.failedBranches.length + result.failedRemotes.length}`,
    `prunedRemotes=${result.prunedRemotes.length}`,
    `garbageCollectionRun=${result.garbageCollectionRun}`,
    `spaceReclaimed=${result.spaceReclaimed}`,
  ].join(' ') + '\n'
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel)
}

// Canonicalizes a path whose trailing components may not exist yet, so symlinks in existing ancestors are followed.
function realpathOfExistingPrefix(path: string): string {
  let current = path
  const missing: string[] = []
  while (!pathEntryExists(current) && dirname(current) !== current) {
    missing.unshift(basename(current))
    current = dirname(current)
  }
  return resolve(realpathSync(current), ...missing)
}

const LOG_FILE_OUTSIDE_REPO_ERROR = 'schedule.logFile must be a path inside the repository'

function writeScheduleLog(logFile: string, result: CleanResult, cwd?: string) {
  const root = resolve(cwd ?? process.cwd())
  const resolvedPath = resolve(root, logFile)
  // Lexical checks short-circuit so realpath is only consulted for paths that pass them.
  if (
    isAbsolute(logFile) ||
    !isInside(root, resolvedPath) ||
    !isInside(realpathOfExistingPrefix(root), realpathOfExistingPrefix(resolvedPath))
  ) {
    throw new Error(LOG_FILE_OUTSIDE_REPO_ERROR)
  }
  mkdirSync(dirname(resolvedPath), { recursive: true })
  appendFileSync(resolvedPath, formatLogLine(result), 'utf8')
}

function createCycleRunner(
  config: BroomConfig & { schedule: NonNullable<BroomConfig['schedule']> },
  cwd?: string,
) {
  const schedule = config.schedule
  let cycleInFlight = false

  return async () => {
    if (cycleInFlight) {
      if (!config.json) {
        logger.warn('Skipping scheduled cleanup because the previous cycle is still running.')
      }
      return
    }

    cycleInFlight = true

    try {
      if (!config.json) {
        logger.info(
          `Running scheduled cleanup (${schedule.interval}, ${config.dryRun ? 'dry-run' : 'live'})`,
        )
      }

      const result = await cleanCommand(config, cwd)

      if (schedule.logFile) {
        try {
          writeScheduleLog(schedule.logFile, result, cwd)
          if (!config.json) logger.info(`Appended cleanup log to ${schedule.logFile}`)
        } catch (error: unknown) {
          if (!config.json) {
            logger.warn(`Failed to append cleanup log to ${schedule.logFile}: ${errorMessage(error)}`)
          }
        }
      }
    } finally {
      cycleInFlight = false
    }
  }
}

function installShutdownHandlers(stopTimer: () => void, config: BroomConfig) {
  const shutdown = (signal: NodeJS.Signals) => {
    stopTimer()
    if (!config.json) {
      logger.info(`Received ${signal}; shutting down daemon.`)
    }
    process.exit(0)
  }

  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

export async function daemonCommand(
  config: BroomConfig,
  options: DaemonOptions = {},
  cwd?: string,
): Promise<void> {
  if (!config.schedule) {
    logger.error('Scheduled cleanup requires a schedule entry in .gitbroomrc.')
    process.exitCode = 1
    return
  }

  if (!config.dryRun && !config.skipConfirmation) {
    logger.error('Live daemon runs require --yes so scheduled cleanups never block on confirmation.')
    process.exitCode = 1
    return
  }

  const schedule = config.schedule
  const runCycle = createCycleRunner({ ...config, schedule }, cwd)

  if (options.runOnce) {
    await runCycle()
    return
  }

  const reportCycleError = (error: unknown) => {
    logger.error(`Scheduled cleanup failed: ${errorMessage(error)}`)
  }

  void runCycle().catch(reportCycleError)

  const intervalMs = intervalToMs(schedule.interval)
  if (!config.json) {
    logger.info(`Daemon mode active; next cleanup runs every ${schedule.interval}.`)
  }

  const stopTimer = startRepeatingTimer(intervalMs, () => {
    void runCycle().catch(reportCycleError)
  })

  installShutdownHandlers(stopTimer, config)
}
