import chalk from 'chalk'
import type {
  BranchAgeBucket,
  BranchAgeHistogramEntry,
  BranchAuthor,
  BroomConfig,
  BranchCategory,
  BranchesReport,
  BranchReportEntry,
  GitBranch,
} from '../types/index.js'
import {
  getBranchAuthors,
  getLocalBranches,
  getMergedBranches,
  getStaleBranches,
} from '../core/git.js'
import { isProtectedBranch } from '../core/safety.js'
import { logger } from '../utils/logger.js'

const AGE_BUCKETS: readonly BranchAgeBucket[] = [
  '0-7d',
  '7-30d',
  '30-90d',
  '90d+',
]
const HISTOGRAM_BAR_WIDTH = 20

function formatDate(date: Date): string {
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24))
  if (diffDays === 0) return 'today'
  if (diffDays === 1) return '1 day ago'
  if (diffDays < 30) return `${diffDays} days ago`
  if (diffDays < 365) return `${Math.floor(diffDays / 30)} months ago`
  return `${Math.floor(diffDays / 365)} years ago`
}

function branchRow(branch: BranchReportEntry, category: string, showAuthors: boolean): string[] {
  const row = [
    branch.name,
    category,
    formatDate(branch.lastCommitDate),
    branch.lastCommitSubject.slice(0, 50),
  ]
  if (showAuthors) {
    row.push(formatAuthor(branch.author))
  }
  return row
}

function formatAuthor(author: BranchAuthor | undefined): string {
  if (!author) return '(unknown)'
  return author.email ? `${author.name} <${author.email}>` : author.name
}

function matchesAuthor(author: BranchAuthor | undefined, query: string | undefined): boolean {
  if (!query) return true
  if (!author) return false
  const needle = query.toLowerCase()
  return (
    author.name.toLowerCase().includes(needle) || author.email.toLowerCase().includes(needle)
  )
}

function categoryLabel(category: BranchCategory): string {
  switch (category) {
    case 'merged':
      return chalk.green('merged')
    case 'stale':
      return chalk.yellow('stale')
    case 'active':
      return chalk.blue('active')
    case 'protected':
      return chalk.red('protected')
  }
}

function matchesFilter(category: BranchCategory, options: { merged?: boolean; stale?: boolean }): boolean {
  if (options.merged && options.stale) return category === 'merged' || category === 'stale'
  if (options.merged) return category === 'merged'
  if (options.stale) return category === 'stale'
  return true
}

export function getBranchAgeBucket(
  lastCommitDate: Date,
  now = new Date(),
): BranchAgeBucket {
  const ageDays = Math.max(
    0,
    Math.floor(
      (now.getTime() - lastCommitDate.getTime()) / (1000 * 60 * 60 * 24),
    ),
  )

  if (ageDays <= 7) return '0-7d'
  if (ageDays <= 30) return '7-30d'
  if (ageDays <= 90) return '30-90d'
  return '90d+'
}

export function buildBranchAgeHistogram(
  branches: Pick<GitBranch, 'lastCommitDate'>[],
  now = new Date(),
): BranchAgeHistogramEntry[] {
  const counts = new Map<BranchAgeBucket, number>(
    AGE_BUCKETS.map((bucket) => [bucket, 0]),
  )

  for (const branch of branches) {
    const bucket = getBranchAgeBucket(branch.lastCommitDate, now)
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
  }

  return AGE_BUCKETS.map((bucket) => ({
    bucket,
    count: counts.get(bucket) ?? 0,
  }))
}

function colorHistogramRow(bucket: BranchAgeBucket, row: string): string {
  if (bucket === '0-7d') return chalk.green(row)
  if (bucket === '90d+') return chalk.red(row)
  return chalk.yellow(row)
}

function renderBranchAgeHistogram(histogram: BranchAgeHistogramEntry[]): void {
  logger.header('Branch Age Histogram')

  const maxCount = Math.max(...histogram.map((entry) => entry.count), 1)
  for (const entry of histogram) {
    const barLength =
      entry.count === 0
        ? 0
        : Math.max(
            1,
            Math.round((entry.count / maxCount) * HISTOGRAM_BAR_WIDTH),
          )
    const bar = '█'.repeat(barLength).padEnd(HISTOGRAM_BAR_WIDTH)
    const row = `${entry.bucket.padEnd(7)} ${bar} ${entry.count}`
    console.log(colorHistogramRow(entry.bucket, row))
  }
}

interface ClassifiedBranches {
  merged: GitBranch[]
  stale: GitBranch[]
  active: GitBranch[]
  protected: GitBranch[]
}

function classifyBranches(
  localBranches: GitBranch[],
  mergedNames: Set<string>,
  staleNames: Set<string>,
  config: BroomConfig,
): ClassifiedBranches {
  const classified: ClassifiedBranches = { merged: [], stale: [], active: [], protected: [] }

  for (const branch of localBranches) {
    if (isProtectedBranch(branch.name, config)) {
      classified.protected.push(branch)
    } else if (mergedNames.has(branch.name)) {
      classified.merged.push(branch)
    } else if (staleNames.has(branch.name)) {
      classified.stale.push(branch)
    } else {
      classified.active.push(branch)
    }
  }

  return classified
}

function buildBranchesReport(
  classified: ClassifiedBranches,
  input: {
    totalBranches: number
    staleDays: number
    authors: Map<string, BranchAuthor>
    showAuthors: boolean
  },
  options: {
    merged?: boolean
    stale?: boolean
    histogram?: boolean
    author?: string
  },
): BranchesReport {
  const allBranches = [
    ...classified.merged.map((branch) => ({ ...branch, category: 'merged' as const })),
    ...classified.stale.map((branch) => ({ ...branch, category: 'stale' as const })),
    ...classified.active.map((branch) => ({ ...branch, category: 'active' as const })),
    ...classified.protected.map((branch) => ({ ...branch, category: 'protected' as const })),
  ].map((branch) => ({ ...branch, author: input.authors.get(branch.name) }))

  const report: BranchesReport = {
    staleDays: input.staleDays,
    counts: {
      total: input.totalBranches,
      merged: classified.merged.length,
      stale: classified.stale.length,
      active: classified.active.length,
      protected: classified.protected.length,
    },
    branches: allBranches
      .filter((branch) => matchesFilter(branch.category, options))
      .filter((branch) => matchesAuthor(branch.author, options.author))
      .map((branch) => ({
        name: branch.name,
        category: branch.category,
        lastCommitDate: branch.lastCommitDate,
        lastCommitHash: branch.lastCommitHash,
        lastCommitSubject: branch.lastCommitSubject,
        ...(input.showAuthors ? { author: branch.author } : {}),
      })),
  }

  if (options.histogram) {
    report.histogram = buildBranchAgeHistogram(report.branches)
  }

  return report
}

function renderBranchesOutput(report: BranchesReport, showAuthors: boolean): void {
  logger.header('Branches')

  const header = ['NAME', 'STATUS', 'LAST COMMIT', 'SUBJECT']
  if (showAuthors) header.push('AUTHOR')
  const rows: string[][] = [header]

  for (const branch of report.branches) {
    rows.push(branchRow(branch, categoryLabel(branch.category), showAuthors))
  }

  if (rows.length === 1) {
    logger.info('No branches found matching criteria.')
  } else {
    logger.table(rows)
    console.log()
    logger.info(
      `Total: ${report.counts.total} | Merged: ${report.counts.merged} | Stale: ${report.counts.stale} | Active: ${report.counts.active} | Protected: ${report.counts.protected}`,
    )
  }

  if (report.histogram) renderBranchAgeHistogram(report.histogram)
}

export async function branchesCommand(
  config: BroomConfig,
  options: {
    merged?: boolean
    stale?: boolean
    staleDays?: number
    histogram?: boolean
    showAuthors?: boolean
    author?: string
  },
  cwd?: string,
): Promise<BranchesReport> {
  const showAuthors = Boolean(options.showAuthors || options.author)
  const localBranches = await getLocalBranches(cwd)
  const mergedNames = new Set(await getMergedBranches(cwd))
  const staleDays = options.staleDays ?? config.staleDays
  const staleBranches = await getStaleBranches(staleDays, cwd)
  const staleNames = new Set(staleBranches.map((b) => b.name))
  const authors = showAuthors ? await getBranchAuthors(cwd) : new Map<string, BranchAuthor>()

  const classified = classifyBranches(localBranches, mergedNames, staleNames, config)
  const report = buildBranchesReport(
    classified,
    { totalBranches: localBranches.length, staleDays, authors, showAuthors },
    options,
  )

  if (config.json) {
    logger.json(report)
    return report
  }

  renderBranchesOutput(report, showAuthors)
  return report
}
