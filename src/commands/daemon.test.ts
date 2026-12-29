import { execFileSync } from 'child_process'
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, dirname, join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BroomConfig, CleanResult } from '../types/index.js'
import { logger } from '../utils/logger.js'

const cleanMocks = vi.hoisted(() => ({
  cleanCommand: vi.fn(),
}))

const fsMocks = vi.hoisted(() => ({
  actualAppendFileSync: undefined as typeof import('fs').appendFileSync | undefined,
  actualStatSync: undefined as typeof import('fs').statSync | undefined,
  appendFileSync: vi.fn(),
  statSync: vi.fn(),
}))

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  fsMocks.actualAppendFileSync = actual.appendFileSync
  fsMocks.actualStatSync = actual.statSync
  fsMocks.statSync.mockImplementation(actual.statSync)
  return {
    ...actual,
    appendFileSync: fsMocks.appendFileSync,
    statSync: fsMocks.statSync,
  }
})

vi.mock('./clean.js', () => ({ cleanCommand: cleanMocks.cleanCommand }))

import { daemonCommand } from './daemon.js'
import { makeTempDir as makeSharedTempDir } from '../test-utils/temp-dir.js'
import { makeConfig } from '../test-utils/config.js'

const baseConfig: BroomConfig = makeConfig({
  dryRun: false,
  skipConfirmation: true,
  schedule: {
    interval: 'daily',
  },
})

function makeTempDir() {
  return makeSharedTempDir('daemon')
}

function makeGitRepo() {
  const cwd = makeTempDir()
  execFileSync('git', ['init', '-q'], { cwd })
  return cwd
}

function makeTrackedRepo() {
  const cwd = makeGitRepo()
  writeFileSync(join(cwd, 'package.json'), '{}\n')
  execFileSync('git', ['add', 'package.json'], { cwd })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd })
  return cwd
}

function makeTrackedReadmeRepo() {
  const cwd = makeTrackedRepo()
  writeFileSync(join(cwd, 'README.md'), '# readme\n')
  execFileSync('git', ['add', 'README.md'], { cwd })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'readme'], { cwd })
  return cwd
}

function makeResult(overrides: Partial<CleanResult> = {}): CleanResult {
  return {
    dryRun: true,
    aggressive: false,
    staleDays: 90,
    currentBranch: 'main',
    candidateBranches: [],
    skippedBranches: [],
    deletedBranches: [],
    failedBranches: [],
    remotes: ['origin'],
    prunedRemotes: [],
    failedRemotes: [],
    garbageCollectionRun: false,
    beforeSize: 2048,
    afterSize: 2048,
    spaceReclaimed: 0,
    ...overrides,
  }
}

function runOnceWithLogFile(cwd: string, logFile: string, result: CleanResult = makeResult()) {
  cleanMocks.cleanCommand.mockResolvedValue(result)
  return daemonCommand({ ...baseConfig, schedule: { interval: 'daily', logFile } }, { runOnce: true }, cwd)
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, resolve, reject }
}

describe('daemonCommand', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let errorSpy: ReturnType<typeof vi.spyOn>
  let originalExitCode: string | number | null | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    fsMocks.appendFileSync.mockImplementation((...args) => {
      const [path, data, options] = args as Parameters<typeof import('fs').appendFileSync>
      fsMocks.actualAppendFileSync?.(path, data, options)
    })
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    originalExitCode = process.exitCode
    process.exitCode = undefined
  })

  afterEach(() => {
    vi.useRealTimers()
    logSpy.mockRestore()
    errorSpy.mockRestore()
    process.exitCode = originalExitCode
  })

  it('runs a single scheduled cleanup cycle and exits in run-once mode', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())

    await daemonCommand(baseConfig, { runOnce: true }, 'C:\\repo')

    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(1)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledWith(baseConfig, 'C:\\repo')
  })

  it('propagates cleanup failures in run-once mode', async () => {
    const error = new Error('clean failed')
    cleanMocks.cleanCommand.mockRejectedValue(error)

    await expect(daemonCommand(baseConfig, { runOnce: true }, 'C:\\repo')).rejects.toThrow(error)

    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(1)
  })

  it('appends cleanup activity to the configured log file', async () => {
    const cwd = makeGitRepo()
    const logFile = 'logs/git-broom.log'
    cleanMocks.cleanCommand.mockResolvedValue(
      makeResult({
        deletedBranches: ['feature/old'],
        prunedRemotes: ['origin'],
        garbageCollectionRun: true,
        spaceReclaimed: 1024,
      }),
    )

    await daemonCommand(
      {
        ...baseConfig,
        schedule: {
          interval: 'weekly',
          logFile,
        },
      },
      { runOnce: true },
      cwd,
    )

    const logPath = join(cwd, logFile)
    expect(existsSync(logPath)).toBe(true)
    const contents = readFileSync(logPath, 'utf8')
    expect(contents).toContain('deleted=1')
    expect(contents).toContain('prunedRemotes=1')
    expect(contents).toContain('garbageCollectionRun=true')
  })

  it('does not create or append the schedule log in dry-run mode', async () => {
    const cwd = makeGitRepo()
    const logFile = 'logs/git-broom.log'
    cleanMocks.cleanCommand.mockResolvedValue(makeResult({ dryRun: true }))

    await daemonCommand(
      { ...baseConfig, dryRun: true, schedule: { interval: 'daily', logFile } },
      { runOnce: true },
      cwd,
    )

    expect(existsSync(join(cwd, 'logs'))).toBe(false)
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('[dry-run] Would append cleanup log to logs/git-broom.log'),
    )
  })

  it('warns in dry-run mode when the schedule log path would be rejected', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult({ dryRun: true }))
    const cwd = makeGitRepo()
    const warnSpy = vi.spyOn(logger, 'warn')

    await daemonCommand(
      { ...baseConfig, dryRun: true, schedule: { interval: 'daily', logFile: '../escaped.log' } },
      { runOnce: true },
      cwd,
    )

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Would append'))
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it.skipIf(process.platform === 'win32')('appends to the in-repo target of a dangling logFile symlink', async () => {
    const cwd = makeGitRepo()
    mkdirSync(join(cwd, 'logs'))
    symlinkSync(join(cwd, 'missing', 'target.log'), join(cwd, 'logs', 'out.log'))

    await runOnceWithLogFile(cwd, 'logs/out.log', makeResult({ deletedBranches: ['feature/old'] }))

    expect(readFileSync(join(cwd, 'missing', 'target.log'), 'utf8')).toContain('deleted=1')
  })

  it.skipIf(process.platform === 'win32')('resolves `..` in a dangling logFile symlink target after following directory symlinks', async () => {
    const cwd = makeGitRepo()
    mkdirSync(join(cwd, 'nested', 'deep'), { recursive: true })
    symlinkSync(join(cwd, 'nested', 'deep'), join(cwd, 'alias'), 'dir')
    symlinkSync('alias/../target.log', join(cwd, 'out.log'))

    await runOnceWithLogFile(cwd, 'out.log', makeResult({ deletedBranches: ['feature/old'] }))

    expect(readFileSync(join(cwd, 'nested', 'target.log'), 'utf8')).toContain('deleted=1')
    expect(existsSync(join(cwd, 'target.log'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('refuses a dangling logFile symlink whose target leaves the repository', async () => {
    const cwd = makeTempDir()
    const outside = makeTempDir()
    symlinkSync(join(outside, 'missing', 'target.log'), join(cwd, 'out.log'))
    const warnSpy = vi.spyOn(logger, 'warn')

    await runOnceWithLogFile(cwd, 'out.log')

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(existsSync(join(outside, 'missing'))).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it.skipIf(process.platform === 'win32')('refuses `..` after a missing component in a dangling logFile symlink target', async () => {
    const cwd = makeGitRepo()
    symlinkSync('missing/../inside.log', join(cwd, 'out.log'))

    await runOnceWithLogFile(cwd, 'out.log')

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(existsSync(join(cwd, 'inside.log'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('treats backslashes in a POSIX logFile symlink target as filename characters', async () => {
    const cwd = makeGitRepo()
    symlinkSync('dir\\target.log', join(cwd, 'out.log'))

    await runOnceWithLogFile(cwd, 'out.log', makeResult({ deletedBranches: ['feature/old'] }))

    expect(readFileSync(join(cwd, 'dir\\target.log'), 'utf8')).toContain('deleted=1')
    expect(existsSync(join(cwd, 'dir', 'target.log'))).toBe(false)
  })

  it('refuses schedule log files outside the repository', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeTempDir()
    const warnSpy = vi.spyOn(logger, 'warn')

    for (const logFile of ['../escaped.log', join(tmpdir(), 'absolute.log')]) {
      await daemonCommand(
        { ...baseConfig, schedule: { interval: 'daily', logFile } },
        { runOnce: true },
        cwd,
      )
    }

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it.skipIf(process.platform === 'win32')('refuses schedule log files reached through a symlink that leaves the repository', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeTempDir()
    const outside = makeTempDir()
    symlinkSync(outside, join(cwd, 'linked'), 'dir')
    const warnSpy = vi.spyOn(logger, 'warn')

    await daemonCommand(
      { ...baseConfig, schedule: { interval: 'daily', logFile: 'linked/activity.log' } },
      { runOnce: true },
      cwd,
    )

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(existsSync(join(outside, 'activity.log'))).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it('refuses schedule log files inside the git directory', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeGitRepo()
    const configPath = join(cwd, '.git', 'config')
    const before = readFileSync(configPath, 'utf8')
    const warnSpy = vi.spyOn(logger, 'warn')

    for (const logFile of ['.git/config', '.git/hooks/pre-commit']) {
      await daemonCommand(
        { ...baseConfig, schedule: { interval: 'daily', logFile } },
        { runOnce: true },
        cwd,
      )
    }

    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it('refuses schedule log files that are tracked in the repository', async () => {
    const cwd = makeTrackedRepo()
    const before = readFileSync(join(cwd, 'package.json'), 'utf8')
    const warnSpy = vi.spyOn(logger, 'warn')

    await runOnceWithLogFile(cwd, 'package.json')

    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toBe(before)
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must not be a tracked file'))
    warnSpy.mockRestore()
  })

  it('refuses a case-variant schedule log file when the volume is case-insensitive', async () => {
    const cwd = makeTrackedReadmeRepo()
    const warnSpy = vi.spyOn(logger, 'warn')
    const realRoot = realpathSync(cwd)
    const actualStatSync = fsMocks.actualStatSync!
    fsMocks.statSync.mockImplementation((path: unknown, options?: unknown) =>
      actualStatSync(String(path).toLowerCase() === realRoot.toLowerCase() ? realRoot : (path as string), options as never),
    )

    try {
      await runOnceWithLogFile(cwd, 'readme.md')
    } finally {
      fsMocks.statSync.mockImplementation(actualStatSync)
    }

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must not be a tracked file'))
    warnSpy.mockRestore()
  })

  it('allows a case-variant schedule log file when the volume is case-sensitive', async () => {
    const cwd = makeTrackedReadmeRepo()
    const warnSpy = vi.spyOn(logger, 'warn')
    const realRoot = realpathSync(cwd)
    const swapped = [...basename(realRoot)].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join('')
    const swappedPath = join(dirname(realRoot), swapped)
    const actualStatSync = fsMocks.actualStatSync!
    fsMocks.statSync.mockImplementation((path: unknown, options?: unknown) =>
      String(path) === swappedPath ? undefined : actualStatSync(path as string, options as never),
    )

    try {
      await runOnceWithLogFile(cwd, 'readme.md')
    } finally {
      fsMocks.statSync.mockImplementation(actualStatSync)
    }

    expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('must not be a tracked file'))
    warnSpy.mockRestore()
  })

  it('refuses tracked schedule log files even when GIT_LITERAL_PATHSPECS is set', async () => {
    const cwd = makeTrackedRepo()
    const warnSpy = vi.spyOn(logger, 'warn')
    const previous = process.env.GIT_LITERAL_PATHSPECS
    process.env.GIT_LITERAL_PATHSPECS = '1'

    try {
      await runOnceWithLogFile(cwd, 'package.json')
    } finally {
      if (previous === undefined) delete process.env.GIT_LITERAL_PATHSPECS
      else process.env.GIT_LITERAL_PATHSPECS = previous
    }

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must not be a tracked file'))
    warnSpy.mockRestore()
  })

  it('refuses schedule log files that are hard links to tracked files', async () => {
    const cwd = makeTrackedRepo()
    linkSync(join(cwd, 'package.json'), join(cwd, 'alias.log'))
    const before = readFileSync(join(cwd, 'package.json'), 'utf8')
    const warnSpy = vi.spyOn(logger, 'warn')

    await runOnceWithLogFile(cwd, 'alias.log')

    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toBe(before)
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must not be a hard link'))
    warnSpy.mockRestore()
  })

  it('refuses schedule log files whose .git component differs only in case', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeGitRepo()
    const warnSpy = vi.spyOn(logger, 'warn')

    await daemonCommand(
      { ...baseConfig, schedule: { interval: 'daily', logFile: '.GIT/config' } },
      { runOnce: true },
      cwd,
    )

    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it.skipIf(process.platform === 'win32')('refuses schedule log files reached through a symlink into the git directory', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeGitRepo()
    symlinkSync(join(cwd, '.git'), join(cwd, 'git-alias'), 'dir')
    const configPath = join(cwd, '.git', 'config')
    const before = readFileSync(configPath, 'utf8')
    const warnSpy = vi.spyOn(logger, 'warn')

    await daemonCommand(
      { ...baseConfig, schedule: { interval: 'daily', logFile: 'git-alias/config' } },
      { runOnce: true },
      cwd,
    )

    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(fsMocks.appendFileSync).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('must be a path inside the repository'))
    warnSpy.mockRestore()
  })

  it('allows schedule log file names that start with two dots', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())
    const cwd = makeGitRepo()
    mkdirSync(join(cwd, 'logs'))

    await daemonCommand(
      { ...baseConfig, schedule: { interval: 'daily', logFile: '..logs/run.log' } },
      { runOnce: true },
      cwd,
    )

    expect(existsSync(join(cwd, '..logs', 'run.log'))).toBe(true)
  })

  it('continues when schedule log writing fails', async () => {
    fsMocks.appendFileSync.mockImplementation(() => {
      throw new Error('disk full')
    })
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())

    await expect(
      daemonCommand(
        {
          ...baseConfig,
          schedule: {
            interval: 'weekly',
            logFile: 'logs/git-broom.log',
          },
        },
        { runOnce: true },
        'C:\\repo',
      ),
    ).resolves.toBeUndefined()

    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(1)
    expect(logSpy).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('Failed to append cleanup log'))
  })

  it('escapes control characters in the schedule log file path before printing', async () => {
    const cwd = makeGitRepo()
    fsMocks.appendFileSync.mockImplementation(() => {})
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())

    await daemonCommand(
      {
        ...baseConfig,
        schedule: {
          interval: 'weekly',
          logFile: 'logs/\u001b[2Jpwned.log',
        },
      },
      { runOnce: true },
      cwd,
    )

    const messages = logSpy.mock.calls.map((call) => String(call[1]))
    expect(messages.some((message) => message.includes('Appended cleanup log to'))).toBe(true)
    for (const message of messages) {
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
    }
  })

  it('clears the daemon interval and exits cleanly on SIGTERM', async () => {
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout')
    const onceSpy = vi.spyOn(process, 'once')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await daemonCommand(baseConfig, {}, 'C:\\repo')

    const timerHandle = setTimeoutSpy.mock.results[0]?.value
    const sigtermHandler = onceSpy.mock.calls.find(([event]) => event === 'SIGTERM')?.[1]

    expect(timerHandle).toBeDefined()
    expect(sigtermHandler).toBeTypeOf('function')

    ;(sigtermHandler as (signal: NodeJS.Signals) => void)('SIGTERM')

    expect(clearTimeoutSpy).toHaveBeenCalledWith(timerHandle)
    expect(logSpy).toHaveBeenCalledWith(expect.anything(), 'Received SIGTERM; shutting down daemon.')
    expect(exitSpy).toHaveBeenCalledWith(0)

    setTimeoutSpy.mockRestore()
    clearTimeoutSpy.mockRestore()
    onceSpy.mockRestore()
    exitSpy.mockRestore()
  })

  it('skips a scheduled tick while the previous cleanup is still running', async () => {
    vi.useFakeTimers()
    const scheduledRun = createDeferred<CleanResult>()
    cleanMocks.cleanCommand.mockResolvedValueOnce(makeResult()).mockReturnValueOnce(scheduledRun.promise)

    const onceSpy = vi.spyOn(process, 'once')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await daemonCommand(baseConfig, {}, 'C:\\repo')

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(2)
    expect(logSpy).toHaveBeenCalledWith(
      expect.anything(),
      'Skipping scheduled cleanup because the previous cycle is still running.',
    )

    scheduledRun.resolve(makeResult())
    await vi.advanceTimersByTimeAsync(0)

    const sigtermHandler = onceSpy.mock.calls.find(([event]) => event === 'SIGTERM')?.[1]
    expect(sigtermHandler).toBeTypeOf('function')
    ;(sigtermHandler as (signal: NodeJS.Signals) => void)('SIGTERM')

    expect(exitSpy).toHaveBeenCalledWith(0)

    onceSpy.mockRestore()
    exitSpy.mockRestore()
    vi.useRealTimers()
  })

  it('does not run a monthly cycle early when the interval exceeds the max timer delay', async () => {
    vi.useFakeTimers()
    cleanMocks.cleanCommand.mockResolvedValue(makeResult())

    const onceSpy = vi.spyOn(process, 'once')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await daemonCommand({ ...baseConfig, schedule: { interval: 'monthly' } }, {}, 'C:\\repo')
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(1)

    const dayMs = 24 * 60 * 60 * 1000
    await vi.advanceTimersByTimeAsync(29 * dayMs)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(dayMs)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(2)

    const sigtermHandler = onceSpy.mock.calls.find(([event]) => event === 'SIGTERM')?.[1]
    ;(sigtermHandler as (signal: NodeJS.Signals) => void)('SIGTERM')

    onceSpy.mockRestore()
    exitSpy.mockRestore()
    vi.useRealTimers()
  })

  it('logs and keeps the daemon active when the initial cycle fails', async () => {
    vi.useFakeTimers()
    cleanMocks.cleanCommand.mockRejectedValueOnce(new Error('initial failure')).mockResolvedValueOnce(makeResult())

    const onceSpy = vi.spyOn(process, 'once')
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)

    await daemonCommand(baseConfig, {}, 'C:\\repo')
    await vi.advanceTimersByTimeAsync(0)
    expect(errorSpy).toHaveBeenCalledWith(expect.anything(), 'Scheduled cleanup failed: initial failure')

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(cleanMocks.cleanCommand).toHaveBeenCalledTimes(2)

    const sigtermHandler = onceSpy.mock.calls.find(([event]) => event === 'SIGTERM')?.[1]
    expect(sigtermHandler).toBeTypeOf('function')
    ;(sigtermHandler as (signal: NodeJS.Signals) => void)('SIGTERM')

    expect(exitSpy).toHaveBeenCalledWith(0)

    onceSpy.mockRestore()
    exitSpy.mockRestore()
    vi.useRealTimers()
  })

  it('fails safely when no schedule is configured', async () => {
    await daemonCommand({ ...baseConfig, schedule: undefined }, { runOnce: true }, 'C:\\repo')

    expect(cleanMocks.cleanCommand).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBe(1)
  })

  it('fails safely for live daemon runs without skip confirmation', async () => {
    await daemonCommand(
      {
        ...baseConfig,
        dryRun: false,
        skipConfirmation: false,
      },
      { runOnce: true },
      'C:\\repo',
    )

    expect(cleanMocks.cleanCommand).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBe(1)
  })

  it('fails safely for json live daemon runs without skip confirmation', async () => {
    await daemonCommand(
      {
        ...baseConfig,
        dryRun: false,
        skipConfirmation: false,
        json: true,
      },
      { runOnce: true },
      'C:\\repo',
    )

    expect(cleanMocks.cleanCommand).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledTimes(1)
    expect(process.exitCode).toBe(1)
  })
})
