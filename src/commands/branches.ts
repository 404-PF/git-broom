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
  getCurrentBranch,
  getWorktreeBranches,
} from '../core/git.js'
import {
  filterDeletableMerged,
  loadClassifiedBranches,
  type ClassifiedBranches,
} from '../core/classify.js'
import { logger } from '../utils/logger.js'
import { pluralize } from '../utils/text.js'

const AGE_BUCKET_LIMITS: readonly { maxDays: number; bucket: BranchAgeBucket }[] = [
  { maxDays: 7, bucket: '0-7d' },
  { maxDays: 30, bucket: '7-30d' },
  { maxDays: 90, bucket: '30-90d' },
]
const AGE_BUCKET_FALLBACK: BranchAgeBucket = '90d+'
const AGE_BUCKETS: readonly BranchAgeBucket[] = [
  ...AGE_BUCKET_LIMITS.map((limit) => limit.bucket),
  AGE_BUCKET_FALLBACK,
]
const HISTOGRAM_BAR_WIDTH = 20

function ageInDays(date: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24)))
}

const RELATIVE_DATE_UNITS: readonly {
  maxDays: number
  unitDays: number
  label: (count: number) => string
}[] = [
  { maxDays: 30, unitDays: 1, label: (count) => pluralize(count, 'day', 'days') },
  { maxDays: 365, unitDays: 30, label: () => 'months' },
  { maxDays: Infinity, unitDays: 365, label: () => 'years' },
]

export function formatDate(date: Date, now = new Date()): string {
  const diffDays = ageInDays(date, now)
  if (diffDays === 0) return 'today'
  const unit =
    RELATIVE_DATE_UNITS.find((candidate) => diffDays < candidate.maxDays) ??
    RELATIVE_DATE_UNITS[RELATIVE_DATE_UNITS.length - 1]
  const count = Math.floor(diffDays / unit.unitDays)
  return `${count} ${unit.label(count)} ago`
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
  const ageDays = ageInDays(lastCommitDate, now)

  const match = AGE_BUCKET_LIMITS.find((limit) => ageDays <= limit.maxDays)
  return match?.bucket ?? AGE_BUCKET_FALLBACK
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
  const allBranches = (Object.keys(classified) as BranchCategory[]).flatMap((category) =>
    classified[category].map((branch) => ({
      ...branch,
      category,
      author: input.authors.get(branch.name),
    })),
  )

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
  const staleDays = options.staleDays ?? config.staleDays
  const currentBranch = await getCurrentBranch(cwd)
  const worktreeBranches = await getWorktreeBranches(cwd)
  const { localBranches, classified } = await loadClassifiedBranches(config, staleDays, cwd)
  // Checked-out and worktree branches are not deletable, so they are not reported as merged (matches status/clean).
  const deletableMerged = filterDeletableMerged(
    classified.merged,
    { currentBranch, worktreeBranches },
    config,
  ).safe
  const deletableNames = new Set(deletableMerged.map((branch) => branch.name))
  const notDeletable = classified.merged.filter((branch) => !deletableNames.has(branch.name))
  classified.merged = deletableMerged
  classified.active = [...notDeletable, ...classified.active]
  const authors = showAuthors ? await getBranchAuthors(cwd) : new Map<string, BranchAuthor>()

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
