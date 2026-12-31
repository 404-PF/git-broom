import type { BroomConfig, BranchAuthor, RepoStatus } from '../types/index.js'

import {
  getBranchAuthors,
  getDanglingObjectsResult,
  getRemotes,
  getGitDirSize,
} from '../core/git.js'
import { getDeletableMerged, loadCleanupState } from '../core/classify.js'
import { formatBytes } from '../utils/format.js'
import { logger } from '../utils/logger.js'
import { escapeControlChars, pluralize } from '../utils/text.js'

export function countBranchesByAuthor(
  authors: Map<string, BranchAuthor>,
): Array<BranchAuthor & { branches: number }> {
  const counts = new Map<string, BranchAuthor & { branches: number }>()
  for (const author of authors.values()) {
    const key = JSON.stringify([author.name, author.email])
    const entry = counts.get(key) ?? { ...author, branches: 0 }
    entry.branches++
    counts.set(key, entry)
  }
  return [...counts.values()].sort((a, b) => b.branches - a.branches)
}

export async function buildStatusReport(
  config: BroomConfig,
  cwd?: string,
  options: { showAuthors?: boolean } = {},
): Promise<RepoStatus> {
  const state = await loadCleanupState(config, cwd)
  const mergedDeletable = getDeletableMerged(state, config)
  const dangling = await getDanglingObjectsResult(cwd)
  const danglingObjects = dangling.error !== undefined ? null : dangling.objects.length
  const danglingError = dangling.error
  const remotes = await getRemotes(cwd)
  const gitDirSize = await getGitDirSize(cwd)

  const report: RepoStatus = {
    currentBranch: state.currentBranch,
    totalBranches: state.localBranches.length,
    mergedBranches: mergedDeletable.length,
    staleBranches: state.classified.stale.length,
    danglingObjects,
    gitDirSize,
    remotes,
    staleDays: config.staleDays,
  }
  if (danglingError !== undefined) report.danglingError = danglingError

  if (options.showAuthors) {
    report.branchAuthors = countBranchesByAuthor(await getBranchAuthors(cwd))
  }

  return report
}

function renderStatus(report: RepoStatus): void {
  logger.header('Repository Status')

  const rows = [
    ['Current branch', report.currentBranch ?? '(detached HEAD)'],
    ['Total branches', String(report.totalBranches)],
    ['Merged branches', String(report.mergedBranches)],
    ['Stale branches (>' + report.staleDays + 'd)', String(report.staleBranches)],
    ['Dangling objects', report.danglingObjects === null ? 'unknown' : String(report.danglingObjects)],
    ['Remotes', report.remotes.map(escapeControlChars).join(', ') || '(none)'],
    ['.git size', formatBytes(report.gitDirSize)],
  ]

  logger.table(rows)
  console.log()

  if (report.danglingError !== undefined) {
    logger.error(`Could not check for dangling objects: ${report.danglingError}`)
  }

  if (report.branchAuthors) {
    logger.header('Branch Authors')
    logger.table(
      report.branchAuthors.map((author) => [
        `${author.name} <${author.email}>`,
        `${author.branches} ${pluralize(author.branches, 'branch', 'branches')}`,
      ]),
    )
    console.log()
  }
}

export async function statusCommand(
  config: BroomConfig,
  cwd?: string,
  options: { showAuthors?: boolean } = {},
): Promise<RepoStatus> {
  const report = await buildStatusReport(config, cwd, options)
  if (report.danglingError !== undefined) process.exitCode = 1

  if (config.json) {
    logger.json(report)
    return report
  }

  renderStatus(report)
  return report
}
