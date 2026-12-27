import { appendFileSync, mkdirSync, statSync } from 'fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'
import type { BroomConfig, CleanResult } from '../types/index.js'
import { logger, humanLog } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { escapeControlChars } from '../utils/text.js'
import { isPathInside, realpathOfExistingPrefix } from '../utils/fs.js'
import { cleanCommand } from './clean.js'
import { intervalToMs, startRepeatingTimer } from '../core/schedule.js'
import { requireYesForJsonMutation } from '../core/safety.js'
import { getGitDirectories, isTrackedPath } from '../core/git.js'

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

const LOG_FILE_OUTSIDE_REPO_ERROR = 'schedule.logFile must be a path inside the repository'
const LOG_FILE_TRACKED_ERROR = 'schedule.logFile must not be a tracked file'
const LOG_FILE_HARD_LINKED_ERROR = 'schedule.logFile must not be a hard link'
const LOG_FILE_CHANGED_ERROR = 'schedule.logFile changed while it was being validated'

// Read-only: validates the log target without creating directories or writing files.
async function resolveScheduleLogPath(logFile: string, cwd?: string): Promise<string> {
  const root = resolve(cwd ?? process.cwd())
  const resolvedPath = resolve(root, logFile)
  // Lexical checks short-circuit so realpath is only consulted for paths that pass them.
  if (isAbsolute(logFile) || !isPathInside(root, resolvedPath)) {
    throw new Error(LOG_FILE_OUTSIDE_REPO_ERROR)
  }
  const canonicalLogPath = realpathOfExistingPrefix(resolvedPath)
  if (!isPathInside(realpathOfExistingPrefix(root), canonicalLogPath)) {
    throw new Error(LOG_FILE_OUTSIDE_REPO_ERROR)
  }
  // All Git lookups run first; the filesystem checks after them are synchronous so nothing can be swapped in before the write.
  const gitDirs = await getGitDirectories(root)
  const candidateWritePath = realpathOfExistingPrefix(resolvedPath)
  // Checks both the indexed (lexical) name and the resolved target so a tracked symlink or a link to a tracked file is caught.
  const trackedCandidates = new Set([
    relative(root, resolvedPath),
    relative(realpathOfExistingPrefix(root), candidateWritePath),
  ])
  for (const candidate of trackedCandidates) {
    if (await isTrackedPath(candidate.split(sep).join('/'), root)) {
      throw new Error(LOG_FILE_TRACKED_ERROR)
    }
  }
  const writePath = realpathOfExistingPrefix(resolvedPath)
  if (writePath !== candidateWritePath) {
    throw new Error(LOG_FILE_CHANGED_ERROR)
  }
  if (!isPathInside(realpathOfExistingPrefix(root), writePath)) {
    throw new Error(LOG_FILE_OUTSIDE_REPO_ERROR)
  }
  const insideGitDir = gitDirs.some((gitDir) => {
    const canonicalGitDir = realpathOfExistingPrefix(gitDir)
    return writePath === canonicalGitDir || isPathInside(canonicalGitDir, writePath)
  })
  // Case-folded so `.GIT` is rejected on case-insensitive volumes where it names the same directory.
  if (insideGitDir || logFile.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) {
    throw new Error(LOG_FILE_OUTSIDE_REPO_ERROR)
  }
  // A hard link shares its inode with another name that may be tracked, so appending would modify that tracked file.
  const existing = statSync(writePath, { throwIfNoEntry: false })
  if (existing && existing.nlink > 1) {
    throw new Error(LOG_FILE_HARD_LINKED_ERROR)
  }
  return writePath
}

async function writeScheduleLog(logFile: string, result: CleanResult, cwd?: string) {
  const writePath = await resolveScheduleLogPath(logFile, cwd)
  mkdirSync(dirname(writePath), { recursive: true })
  appendFileSync(writePath, formatLogLine(result), 'utf8')
}

function createCycleRunner(
  config: BroomConfig & { schedule: NonNullable<BroomConfig['schedule']> },
  cwd?: string,
) {
  const schedule = config.schedule
  let cycleInFlight = false

  return async () => {
    const out = humanLog(config)
    if (cycleInFlight) {
      out.warn('Skipping scheduled cleanup because the previous cycle is still running.')
      return
    }

    cycleInFlight = true

    try {
      out.info(
        `Running scheduled cleanup (${schedule.interval}, ${config.dryRun ? 'dry-run' : 'live'})`,
      )

      const result = await cleanCommand(config, cwd)

      if (schedule.logFile && config.dryRun) {
        try {
          await resolveScheduleLogPath(schedule.logFile, cwd)
          out.info(
            `[dry-run] Would append cleanup log to ${escapeControlChars(schedule.logFile)}: ${escapeControlChars(formatLogLine(result).trimEnd())}`,
          )
        } catch (error: unknown) {
          out.warn(
            `[dry-run] Would fail to append cleanup log to ${escapeControlChars(schedule.logFile)}: ${escapeControlChars(errorMessage(error))}`,
          )
        }
      } else if (schedule.logFile) {
        try {
          await writeScheduleLog(schedule.logFile, result, cwd)
          out.info(`Appended cleanup log to ${escapeControlChars(schedule.logFile)}`)
        } catch (error: unknown) {
          out.warn(
            `Failed to append cleanup log to ${escapeControlChars(schedule.logFile)}: ${escapeControlChars(errorMessage(error))}`,
          )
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
    humanLog(config).info(`Received ${signal}; shutting down daemon.`)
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
    if (config.json) {
      requireYesForJsonMutation(config, 'daemon runs', {})
    } else {
      logger.error('Live daemon runs require --yes so scheduled cleanups never block on confirmation.')
      process.exitCode = 1
    }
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

  const runScheduledCycle = () => {
    void runCycle().catch(reportCycleError)
  }

  runScheduledCycle()

  const intervalMs = intervalToMs(schedule.interval)
  humanLog(config).info(`Daemon mode active; next cleanup runs every ${schedule.interval}.`)

  const stopTimer = startRepeatingTimer(intervalMs, runScheduledCycle)

  installShutdownHandlers(stopTimer, config)
}
