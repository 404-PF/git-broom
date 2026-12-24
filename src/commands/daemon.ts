import { appendFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync } from 'fs'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'path'
import type { BroomConfig, CleanResult } from '../types/index.js'
import { logger, humanLog } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { escapeControlChars } from '../utils/text.js'
import { isPathInside, pathEntryExists } from '../utils/fs.js'
import { cleanCommand } from './clean.js'
import { intervalToMs, startRepeatingTimer } from '../core/schedule.js'
import { requireYesForJsonMutation } from '../core/safety.js'
import { getGitDirectories } from '../core/git.js'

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

const MAX_SYMLINK_HOPS = 40

function isDanglingSymlink(path: string): boolean {
  return lstatSync(path).isSymbolicLink() && !existsSync(path)
}

interface HopBudget {
  hops: number
}

// Walks a symlink target in filesystem order so `..` applies to the directory the kernel would reach,
// not the lexically collapsed path (e.g. `alias/../x` with `alias -> nested/deep` is `nested/x`).
function resolveLinkTarget(base: string, target: string, budget: HopBudget): string {
  const root = parse(target).root
  let current = isAbsolute(target) ? root : base
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/
  for (const part of target.slice(root.length).split(separator)) {
    if (part === '' || part === '.') {
      continue
    }
    if (part === '..') {
      if (!existsSync(current) || !statSync(current).isDirectory()) {
        throw new Error(`Cannot resolve ${target}: ${current} is not a directory`)
      }
      current = dirname(current)
    } else {
      current = canonicalize(join(current, part), budget)
    }
  }
  return current
}

function canonicalize(path: string, budget: HopBudget): string {
  let current = path
  const missing: string[] = []
  while (!pathEntryExists(current) && dirname(current) !== current) {
    missing.unshift(basename(current))
    current = dirname(current)
  }
  if (!isDanglingSymlink(current)) {
    return resolve(realpathSync(current), ...missing)
  }
  if (budget.hops++ >= MAX_SYMLINK_HOPS) {
    throw new Error(`Too many levels of symbolic links resolving ${path}`)
  }
  const target = resolveLinkTarget(realpathSync(dirname(current)), readlinkSync(current), budget)
  return resolve(target, ...missing)
}

// Canonicalizes a path whose trailing components may not exist yet, so symlinks in existing ancestors are followed.
// A dangling symlink is replaced by its target so the containment checks apply to where the write actually lands.
function realpathOfExistingPrefix(path: string): string {
  return canonicalize(path, { hops: 0 })
}

const LOG_FILE_OUTSIDE_REPO_ERROR = 'schedule.logFile must be a path inside the repository'

async function writeScheduleLog(logFile: string, result: CleanResult, cwd?: string) {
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
  // Git metadata (config, hooks, refs) must never be written by a scheduled log.
  const gitDirs = await getGitDirectories(root)
  // Re-canonicalize after the await so a symlink swapped in during it is caught before the write.
  const writePath = realpathOfExistingPrefix(resolvedPath)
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

      if (schedule.logFile) {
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
