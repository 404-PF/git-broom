import type { BroomConfig, BranchAuthor, RepoStatus } from '../types/index.js'

import {
  getBranchAuthors,
  getCurrentBranch,
  getLocalBranches,
  getMergedBranches,
  getStaleBranches,
  getDanglingObjects,
  getRemotes,
  getGitDirSize,
} from '../core/git.js'
import { logger, formatBytes } from '../utils/logger.js'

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

export async function statusCommand(
  config: BroomConfig,
  cwd?: string,
  options: { showAuthors?: boolean } = {},
): Promise<RepoStatus> {
  const currentBranch = await getCurrentBranch(cwd)
  const localBranches = await getLocalBranches(cwd)
  const mergedBranches = await getMergedBranches(cwd)
  const staleBranches = await getStaleBranches(config.staleDays, cwd)
  let danglingObjects: number | null = null
  let danglingError: string | undefined
  try {
    danglingObjects = (await getDanglingObjects(cwd)).length
  } catch (error) {
    danglingError = error instanceof Error ? error.message : String(error)
    process.exitCode = 1
  }
  const remotes = await getRemotes(cwd)
  const gitDirSize = await getGitDirSize(cwd)

  const report: RepoStatus = {
    currentBranch,
    totalBranches: localBranches.length,
    mergedBranches: mergedBranches.length,
    staleBranches: staleBranches.length,
    danglingObjects,
    gitDirSize,
    remotes,
    staleDays: config.staleDays,
  }
  if (danglingError !== undefined) report.danglingError = danglingError

  if (options.showAuthors) {
    report.branchAuthors = countBranchesByAuthor(await getBranchAuthors(cwd))
  }

  if (config.json) {
    logger.json(report)
    return report
  }

  logger.header('Repository Status')

  const rows = [
    ['Current branch', currentBranch ?? '(detached HEAD)'],
    ['Total branches', String(report.totalBranches)],
    ['Merged branches', String(report.mergedBranches)],
    ['Stale branches (>' + config.staleDays + 'd)', String(report.staleBranches)],
    ['Dangling objects', report.danglingObjects === null ? 'unknown' : String(report.danglingObjects)],
    ['Remotes', remotes.join(', ') || '(none)'],
    ['.git size', formatBytes(gitDirSize)],
  ]

  logger.table(rows)
  console.log()

  if (danglingError !== undefined) {
    logger.error(`Could not check for dangling objects: ${danglingError}`)
  }

  if (report.branchAuthors) {
    logger.header('Branch Authors')
    logger.table(
      report.branchAuthors.map((author) => [
        `${author.name} <${author.email}>`,
        `${author.branches} ${author.branches === 1 ? 'branch' : 'branches'}`,
      ]),
    )
    console.log()
  }

  return report
}
