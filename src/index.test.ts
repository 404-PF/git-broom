import { symlinkSync, writeFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { join } from 'path'
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const gitMocks = vi.hoisted(() => ({
  isGitRepo: vi.fn(),
}))

const commandMocks = vi.hoisted(() => ({
  statusCommand: vi.fn(),
  cleanCommand: vi.fn(),
  branchesCommand: vi.fn(),
  objectsCommand: vi.fn(),
  daemonCommand: vi.fn(),
  hooksInstallCommand: vi.fn(),
  hooksCheckCommand: vi.fn(),
}))

vi.mock('./core/git.js', () => gitMocks)
vi.mock('./commands/status.js', () => ({ statusCommand: commandMocks.statusCommand }))
vi.mock('./commands/clean.js', () => ({ cleanCommand: commandMocks.cleanCommand }))
vi.mock('./commands/branches.js', () => ({ branchesCommand: commandMocks.branchesCommand }))
vi.mock('./commands/objects.js', () => ({ objectsCommand: commandMocks.objectsCommand }))
vi.mock('./commands/daemon.js', () => ({ daemonCommand: commandMocks.daemonCommand }))
vi.mock('./commands/hooks.js', () => ({
  hooksInstallCommand: commandMocks.hooksInstallCommand,
  hooksCheckCommand: commandMocks.hooksCheckCommand,
}))

import { createProgram, main } from './index.js'
import { logger } from './utils/logger.js'
import { makeTempDir } from './test-utils/temp-dir.js'

describe('CLI top-level error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    gitMocks.isGitRepo.mockResolvedValue(true)
    commandMocks.statusCommand.mockRejectedValue(new Error('boom'))
    vi.spyOn(logger, 'json').mockImplementation(() => {})
    vi.spyOn(logger, 'error').mockImplementation(() => {})
    process.exitCode = undefined
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.exitCode = undefined
  })

  it('logs human errors and sets exit code 1 by default', async () => {
    await main(['node', 'git-broom', '--repo', makeTempDir('cli'), 'status'])

    expect(logger.error).toHaveBeenCalledWith('boom')
    expect(logger.json).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('emits a JSON error for --json', async () => {
    await main(['node', 'git-broom', '--repo', makeTempDir('cli'), '--json', 'status'])

    expect(logger.json).toHaveBeenCalledWith({ error: 'boom' })
    expect(logger.error).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('emits a JSON error for config-backed json', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ json: true }))

    await main(['node', 'git-broom', '--repo', repo, 'status'])

    expect(logger.json).toHaveBeenCalledWith({ error: 'boom' })
    expect(logger.error).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('emits a single JSON error for invalid --stale-days under --json', async () => {
    const repo = makeTempDir('cli')
    await main(['node', 'git-broom', '--repo', repo, '--json', 'clean', '--stale-days', 'abc'])

    expect(logger.json).toHaveBeenCalledTimes(1)
    expect(logger.json).toHaveBeenCalledWith({
      error: 'Invalid --stale-days value "abc": expected a positive whole number of days',
    })
    expect(logger.error).not.toHaveBeenCalled()
    expect(commandMocks.cleanCommand).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('warns about an invalid config only once when a non-git --repo fails', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ staleDays: 1.5 }))
    gitMocks.isGitRepo.mockResolvedValueOnce(false)
    const warnSpy = vi.spyOn(logger, 'warnStderr').mockImplementation(() => {})

    await main(['node', 'git-broom', '--repo', repo, 'status'])

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(`Not a git repository: ${repo}`)
    expect(process.exitCode).toBe(1)
  })

  it('honors config-backed json for a non-git --repo without repeating the config warning', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ json: true, staleDays: 1.5 }))
    gitMocks.isGitRepo.mockResolvedValueOnce(false)
    const warnSpy = vi.spyOn(logger, 'warnStderr').mockImplementation(() => {})

    await main(['node', 'git-broom', '--repo', repo, 'status'])

    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(logger.json).toHaveBeenCalledTimes(1)
    expect(logger.json).toHaveBeenCalledWith({ error: `Not a git repository: ${repo}` })
    expect(logger.error).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })

  it('emits a single JSON error for a non-git --repo under --json', async () => {
    const repo = makeTempDir('cli')
    gitMocks.isGitRepo.mockResolvedValueOnce(false)
    await main(['node', 'git-broom', '--repo', repo, '--json', 'status'])

    expect(logger.json).toHaveBeenCalledTimes(1)
    expect(logger.json).toHaveBeenCalledWith({ error: `Not a git repository: ${repo}` })
    expect(logger.error).not.toHaveBeenCalled()
    expect(commandMocks.statusCommand).not.toHaveBeenCalled()
    expect(process.exitCode).toBe(1)
  })
})

describe('CLI JSON wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    gitMocks.isGitRepo.mockResolvedValue(true)
  })

  it('passes --json through to statusCommand config', async () => {
    const repo = makeTempDir('cli')
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, '--json', 'status'])

    expect(commandMocks.statusCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.statusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ json: true }),
      repo,
      { showAuthors: undefined },
    )
  })

  it('keeps config-backed json enabled when the CLI flag is omitted', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ json: true }))
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, 'status'])

    expect(commandMocks.statusCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.statusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ json: true }),
      repo,
      { showAuthors: undefined },
    )
  })

  it('lets the CLI disable config-backed json with --no-json', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ json: true }))
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, '--no-json', 'status'])

    expect(commandMocks.statusCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.statusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ json: false }),
      repo,
      { showAuthors: undefined },
    )
  })

  it('applies config-backed verbose and defaults to no dry run when global flags are omitted', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ verbose: true }))
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, 'status'])

    expect(commandMocks.statusCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.statusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: false, verbose: true }),
      repo,
      { showAuthors: undefined },
    )
  })

  it('lets an explicit --dry-run override config-backed dryRun', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ dryRun: false }))
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, '--dry-run', 'status'])

    expect(commandMocks.statusCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.statusCommand).toHaveBeenCalledWith(
      expect.objectContaining({ dryRun: true }),
      repo,
      { showAuthors: undefined },
    )
  })

  it('wires daemon to config-backed schedule and run-once mode', async () => {
    const repo = makeTempDir('cli')
    writeFileSync(
      join(repo, '.gitbroomrc'),
      JSON.stringify({ schedule: { interval: 'weekly', logFile: 'logs/git-broom.log' } }),
    )
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, 'daemon', '--run-once'])

    expect(commandMocks.daemonCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.daemonCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        dryRun: false,
        schedule: {
          interval: 'weekly',
          logFile: 'logs/git-broom.log',
        },
      }),
      { runOnce: true },
      repo,
    )
  })

  it.each([
    ['clean', 'abc'],
    ['clean', '12days'],
    ['clean', '1.5'],
    ['clean', '0'],
    ['branches', 'abc'],
  ])('rejects invalid --stale-days for %s (%s)', async (command, value) => {
    const repo = makeTempDir('cli')
    const program = createProgram()

    await expect(
      program.parseAsync(['node', 'git-broom', '--repo', repo, command, '--stale-days', value]),
    ).rejects.toThrow('Invalid --stale-days value')

    expect(commandMocks.cleanCommand).not.toHaveBeenCalled()
    expect(commandMocks.branchesCommand).not.toHaveBeenCalled()
  })


  it('passes --histogram through to branchesCommand', async () => {
    const repo = makeTempDir('cli')
    const program = createProgram()

    await program.parseAsync([
      'node',
      'git-broom',
      '--repo',
      repo,
      'branches',
      '--histogram',
    ])

    expect(commandMocks.branchesCommand).toHaveBeenCalledTimes(1)
    expect(commandMocks.branchesCommand).toHaveBeenCalledWith(
      expect.anything(),
      {
        merged: undefined,
        stale: undefined,
        staleDays: undefined,
        histogram: true,
      },
      repo,
    )
  })

  it('wires nested hook checks to the repository and hook arguments', async () => {
    const repo = makeTempDir('cli')
    const program = createProgram()

    await program.parseAsync([
      'node',
      'git-broom',
      '--repo',
      repo,
      'hooks',
      'check',
      '--hook',
      'post-checkout',
      'old',
      'new',
      '1',
    ])

    expect(commandMocks.hooksCheckCommand).toHaveBeenCalledWith(
      expect.anything(),
      { hook: 'post-checkout', force: undefined, hookArgs: ['old', 'new', '1'] },
      repo,
    )
  })

  it('wires nested hook installation to the repository', async () => {
    const repo = makeTempDir('cli')
    const program = createProgram()

    await program.parseAsync(['node', 'git-broom', '--repo', repo, 'hooks', 'install'])

    expect(commandMocks.hooksInstallCommand).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }), repo)
  })
})

describe('CLI entrypoint through a symlink', () => {
  it.skipIf(process.platform === 'win32')('runs main when the bin is invoked via a symlink', () => {
    const dir = makeTempDir('cli')
    const link = join(dir, 'git-broom')
    symlinkSync(join(process.cwd(), 'src', 'index.ts'), link)

    const result = spawnSync(process.execPath, ['--import', 'tsx', link, '--help'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage')
  })

  describe('built bin', () => {
    beforeAll(() => {
      const build = spawnSync('npm', ['run', 'build'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: process.platform === 'win32',
      })
      if (build.status !== 0) {
        throw new Error(`build failed: ${build.stderr}`)
      }
    }, 180_000)

    it.skipIf(process.platform === 'win32')('runs dist/index.js with node without tsx', () => {
      const dir = makeTempDir('cli')
      const link = join(dir, 'git-broom')
      symlinkSync(join(process.cwd(), 'dist', 'index.js'), link)

      const result = spawnSync(process.execPath, [link, '--help'], {
        cwd: process.cwd(),
        encoding: 'utf8',
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('Usage')
    })
  })
})
