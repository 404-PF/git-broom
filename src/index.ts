import { Command } from 'commander'
import { readFileSync, realpathSync } from 'fs'
import { fileURLToPath, pathToFileURL } from 'url'
import { resolveConfig } from './core/config.js'
import { isGitRepo } from './core/git.js'
import type { BroomConfig } from './types/index.js'
import { errorMessage } from './utils/errors.js'
import { logger } from './utils/logger.js'
import { isValidStaleDays } from './utils/stale-days.js'
import { statusCommand } from './commands/status.js'
import { cleanCommand } from './commands/clean.js'
import { branchesCommand } from './commands/branches.js'
import { objectsCommand } from './commands/objects.js'
import { daemonCommand } from './commands/daemon.js'
import { hooksCheckCommand, hooksInstallCommand } from './commands/hooks.js'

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

  let parent = cmd.parent
  while (parent.parent) parent = parent.parent
  return parent
}

function explicitGlobalOption<K extends keyof Omit<GlobalOptions, 'repo'>>(
  cmd: Command,
  name: K,
): GlobalOptions[K] | undefined {
  const parent = getParentCommand(cmd)
  return parent.getOptionValueSource(name) === 'default'
    ? undefined
    : parent.opts<GlobalOptions>()[name]
}

function readGlobalOverrides(
  cmd: Command,
): Partial<Omit<GlobalOptions, 'repo'>> & Pick<GlobalOptions, 'repo'> {
  return {
    repo: getParentCommand(cmd).opts<GlobalOptions>().repo,
    dryRun: explicitGlobalOption(cmd, 'dryRun'),
    yes: explicitGlobalOption(cmd, 'yes'),
    aggressive: explicitGlobalOption(cmd, 'aggressive'),
    verbose: explicitGlobalOption(cmd, 'verbose'),
    json: explicitGlobalOption(cmd, 'json'),
  }
}

function readPackageVersion(): string {
  const modulePath = realpathSync(fileURLToPath(import.meta.url))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(modulePath)), 'utf8')) as {
    version: string
  }
  return pkg.version
}

export function createProgram(): Command {
  const program = new Command()

  program
    .name('git-broom')
    .description('A safety-first CLI tool to clean up stale branches and keep repositories tidy.')
    .version(readPackageVersion(), '-v, --version', 'Output the version number')
    .option('--repo <path>', 'Target repository directory', process.cwd())
    .option('--dry-run', 'Show what would happen without making changes')
    .option('--no-dry-run', 'Apply changes without dry run (default)')
    .option('--yes', 'Skip confirmation prompts', false)
    .option('--aggressive', 'Deep clean with aggressive garbage collection', false)
    .option('--verbose', 'Show debug output', false)
    .option('--json', 'Emit machine-readable JSON output')
    .option('--no-json', 'Disable machine-readable JSON output')

  program
    .command('status')
    .description('Show repository hygiene report')
    .option('--show-authors', 'Show how many branches each author last committed to')
    .action(async (opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd)
      await statusCommand(config, repo, { showAuthors: opts.showAuthors })
    })

  program
    .command('clean')
    .description('Clean stale branches and prune objects')
    .option('--stale-days <days>', 'Days of inactivity to consider a branch stale')
    .action(async (opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd, {
        staleDays: parseStaleDays(opts.staleDays),
      })
      await cleanCommand(config, repo)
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
    .option('--show-authors', 'Show the author of the latest commit on each branch')
    .option('--author <name|email>', 'Show only branches whose latest commit author matches (case-insensitive)')
    .action(async (opts, cmd) => {
      const staleDays = parseStaleDays(opts.staleDays)
      const { config, repo } = await loadCommandContext(cmd, { staleDays })
      await branchesCommand(
        config,
        {
          merged: opts.merged,
          stale: opts.stale,
          staleDays,
          histogram: opts.histogram,
          showAuthors: opts.showAuthors,
          author: opts.author,
        },
        repo,
      )
    })

  program
    .command('objects')
    .description('Inspect and prune dangling objects')
    .option('--prune', 'Remove dangling objects')
    .action(async (opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd)
      await objectsCommand(config, { prune: opts.prune }, repo)
    })

  program
    .command('daemon')
    .description('Run scheduled cleanup cycles from .gitbroomrc')
    .option('--run-once', 'Run a single scheduled cleanup cycle and exit')
    .action(async (opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd)
      await daemonCommand(config, { runOnce: opts.runOnce }, repo)
    })

  const hooks = program
    .command('hooks')
    .alias('hook')
    .description('Install and run branch naming Git hooks')

  hooks
    .command('install')
    .description('Install post-checkout, pre-commit, and pre-push hooks')
    .action(async (_opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd)
      await hooksInstallCommand(config, repo)
    })

  hooks
    .command('check')
    .description('Check the current branch name from a Git hook')
    .argument('[hookArgs...]', 'Arguments passed by Git to the hook')
    .option('--hook <hook>', 'Git hook being executed', 'pre-commit')
    .option('--force', 'Bypass branch naming warnings')
    .action(async (hookArgs, opts, cmd) => {
      const { config, repo } = await loadCommandContext(cmd)
      await hooksCheckCommand(config, { hook: opts.hook, force: opts.force, hookArgs }, repo)
    })

  return program
}

function parseStaleDays(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined
  }

  const days = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(days) || !isValidStaleDays(days)) {
    throw new Error(`Invalid --stale-days value "${value}": expected a positive whole number of days`)
  }

  return days
}

const resolvedJsonByProgram = new WeakMap<Command, boolean>()

function rootProgram(cmd: Command): Command {
  let current = cmd
  while (current.parent) current = current.parent
  return current
}

async function loadCommandContext(cmd: Command, extra: Partial<BroomConfig> = {}) {
  const parentOpts = readGlobalOverrides(cmd)
  const config = resolveConfig(parentOpts.repo, {
    dryRun: parentOpts.dryRun,
    skipConfirmation: parentOpts.yes,
    aggressive: parentOpts.aggressive,
    verbose: parentOpts.verbose,
    json: parentOpts.json,
    ...extra,
  })
  resolvedJsonByProgram.set(rootProgram(cmd), config.json)
  await ensureGitRepo(parentOpts.repo)
  return { config, repo: parentOpts.repo }
}

async function ensureGitRepo(repoPath: string) {
  const isRepo = await isGitRepo(repoPath)
  if (!isRepo) {
    throw new Error(`Not a git repository: ${repoPath}`)
  }
}

export async function main(argv?: string[]) {
  const program = createProgram()
  try {
    await program.parseAsync(argv)
  } catch (error) {
    const message = errorMessage(error)
    const { repo, json } = program.opts<GlobalOptions>()
    const useJson = resolvedJsonByProgram.get(program) ?? resolveConfig(repo, { json }).json
    if (useJson) {
      logger.json({ error: message })
    } else {
      logger.error(message)
    }
    process.exitCode = 1
  }
}

// npm installs Unix bins as symlinks; resolve them so argv[1] matches the real module path.
function isEntrypoint(entry: string | undefined): boolean {
  if (!entry) return false
  // With --preserve-symlinks-main, import.meta.url keeps the symlink path, so check the raw entry too.
  if (import.meta.url === pathToFileURL(entry).href) return true
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href
  } catch {
    return false
  }
}

if (isEntrypoint(process.argv[1])) {
  await main()
}
