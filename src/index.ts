import { Command } from 'commander'
import { pathToFileURL } from 'url'
import { resolveConfig } from './core/config.js'
import { isGitRepo } from './core/git.js'
import { logger } from './utils/logger.js'
import { statusCommand } from './commands/status.js'
import { cleanCommand } from './commands/clean.js'
import { branchesCommand } from './commands/branches.js'
import { objectsCommand } from './commands/objects.js'
import { daemonCommand } from './commands/daemon.js'

type GlobalOptions = {
  repo: string
  dryRun: boolean
  yes: boolean
  aggressive: boolean
  verbose: boolean
  json: boolean
}

function getParentCommand(cmd: Command): Command {
  if (!cmd.parent) {
    throw new Error('Expected command to have a parent program')
  }

  return cmd.parent
}

function readGlobalOverrides(cmd: Command): GlobalOptions {
  return getParentCommand(cmd).opts<GlobalOptions>()
}

function maybeOverrideGlobalFlag(
  cmd: Command,
  optionName: 'json',
): Partial<Pick<GlobalOptions, 'json'>> {
  const parent = getParentCommand(cmd)
  const optionValue = parent.opts<GlobalOptions>()[optionName]

  return parent.getOptionValueSource(optionName) === 'default' || optionValue === undefined
    ? {}
    : { [optionName]: optionValue }
}

export function createProgram(): Command {
  const program = new Command()

  program
    .name('git-broom')
    .description('A safety-first CLI tool to clean up stale branches and keep repositories tidy.')
    .version('0.1.0')
    .option('--repo <path>', 'Target repository directory', process.cwd())
    .option('--dry-run', 'Show what would happen without making changes', true)
    .option('--no-dry-run', 'Apply changes without dry run')
    .option('--yes', 'Skip confirmation prompts', false)
    .option('--aggressive', 'Deep clean with aggressive garbage collection', false)
    .option('--verbose', 'Show debug output', false)
    .option('--json', 'Emit machine-readable JSON output')
    .option('--no-json', 'Disable machine-readable JSON output')

  program
    .command('status')
    .description('Show repository hygiene report')
    .action(async (opts, cmd) => {
      const parentOpts = readGlobalOverrides(cmd)
      const config = resolveConfig(parentOpts.repo, {
        dryRun: parentOpts.dryRun,
        skipConfirmation: parentOpts.yes,
        aggressive: parentOpts.aggressive,
        verbose: parentOpts.verbose,
        ...maybeOverrideGlobalFlag(cmd, 'json'),
      })
      await ensureGitRepo(parentOpts.repo)
      await statusCommand(config, parentOpts.repo)
    })

  program
    .command('clean')
    .description('Clean stale branches and prune objects')
    .option('--stale-days <days>', 'Days of inactivity to consider a branch stale')
    .action(async (opts, cmd) => {
      const parentOpts = readGlobalOverrides(cmd)
      const config = resolveConfig(parentOpts.repo, {
        dryRun: parentOpts.dryRun,
        skipConfirmation: parentOpts.yes,
        aggressive: parentOpts.aggressive,
        verbose: parentOpts.verbose,
        ...maybeOverrideGlobalFlag(cmd, 'json'),
        staleDays: parseStaleDays(opts.staleDays),
      } as any)
      await ensureGitRepo(parentOpts.repo)
      await cleanCommand(config, parentOpts.repo)
    })

  program
    .command('branches')
    .description('List and manage branches by state')
    .option('--merged', 'Show only merged branches')
    .option('--stale', 'Show only stale branches')
    .option(
      '--stale-days <days>',
      'Days of inactivity to consider a branch stale',
    )
    .option('--histogram', 'Show branch age distribution histogram')
    .action(async (opts, cmd) => {
      const parentOpts = readGlobalOverrides(cmd)
      const config = resolveConfig(parentOpts.repo, {
        dryRun: parentOpts.dryRun,
        skipConfirmation: parentOpts.yes,
        aggressive: parentOpts.aggressive,
        verbose: parentOpts.verbose,
        ...maybeOverrideGlobalFlag(cmd, 'json'),
        staleDays: parseStaleDays(opts.staleDays),
      } as any)
      await ensureGitRepo(parentOpts.repo)
      await branchesCommand(
        config,
        {
          merged: opts.merged,
          stale: opts.stale,
          staleDays: parseStaleDays(opts.staleDays),
          histogram: opts.histogram,
        },
        parentOpts.repo,
      )
    })

  program
    .command('objects')
    .description('Inspect and prune dangling objects')
    .option('--prune', 'Remove dangling objects')
    .action(async (opts, cmd) => {
      const parentOpts = readGlobalOverrides(cmd)
      const config = resolveConfig(parentOpts.repo, {
        dryRun: parentOpts.dryRun,
        skipConfirmation: parentOpts.yes,
        aggressive: parentOpts.aggressive,
        verbose: parentOpts.verbose,
        ...maybeOverrideGlobalFlag(cmd, 'json'),
      })
      await ensureGitRepo(parentOpts.repo)
      await objectsCommand(config, { prune: opts.prune }, parentOpts.repo)
    })

  program
    .command('daemon')
    .description('Run scheduled cleanup cycles from .gitbroomrc')
    .option('--run-once', 'Run a single scheduled cleanup cycle and exit')
    .action(async (opts, cmd) => {
      const parentOpts = readGlobalOverrides(cmd)
      const config = resolveConfig(parentOpts.repo, {
        dryRun: parentOpts.dryRun,
        skipConfirmation: parentOpts.yes,
        aggressive: parentOpts.aggressive,
        verbose: parentOpts.verbose,
        ...maybeOverrideGlobalFlag(cmd, 'json'),
      })
      await ensureGitRepo(parentOpts.repo)
      await daemonCommand(config, { runOnce: opts.runOnce }, parentOpts.repo)
    })

  return program
}

function parseStaleDays(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined
  }

  const days = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(days) || days < 1) {
    logger.error(`Invalid --stale-days value "${value}": expected a positive whole number of days`)
    process.exit(1)
  }

  return days
}

async function ensureGitRepo(repoPath: string) {
  const isRepo = await isGitRepo(repoPath)
  if (!isRepo) {
    logger.error(`Not a git repository: ${repoPath}`)
    process.exit(1)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  createProgram().parse()
}
