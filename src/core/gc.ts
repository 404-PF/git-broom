import type { BroomConfig } from '../types/index.js'
import { humanLog } from '../utils/logger.js'
import { errorMessage } from '../utils/errors.js'
import { garbageCollect } from './git.js'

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
