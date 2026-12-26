export interface BranchAuthor {
  name: string
  email: string
}

export interface UpstreamSyncResult {
  synced: Set<string>
  // Branches left unsynced only because their remote tip is absent locally (possible when fetching is disabled).
  unverified: Set<string>
}

export interface GitBranch {
  name: string
  lastCommitDate: Date
  lastCommitHash: string
  lastCommitSubject: string
  author?: BranchAuthor
  // Full tip SHA at read time; used as the expected value when deleting so a moved tip is never removed.
  tipSha?: string
}

export const DANGLING_OBJECT_TYPES = ['commit', 'tree', 'blob', 'tag'] as const

export type DanglingObjectType = (typeof DANGLING_OBJECT_TYPES)[number]

export function isDanglingObjectType(value: string): value is DanglingObjectType {
  return (DANGLING_OBJECT_TYPES as readonly string[]).includes(value)
}

export interface DanglingObject {
  type: DanglingObjectType
  hash: string
}

export interface RepoStatus {
  currentBranch: string | null
  totalBranches: number
  mergedBranches: number
  staleBranches: number
  danglingObjects: number | null
  danglingError?: string
  gitDirSize: number
  remotes: string[]
  staleDays: number
  branchAuthors?: Array<BranchAuthor & { branches: number }>
}

export type CleanupReason = 'merged' | 'stale'

export interface CleanResult {
  dryRun: boolean
  aggressive: boolean
  staleDays: number
  currentBranch: string | null
  candidateBranches: Array<{
    name: string
    reason: CleanupReason
  }>
  skippedBranches: string[]
  deletedBranches: string[]
  failedBranches: Array<{ name: string; error: string }>
  remotes: string[]
  prunedRemotes: string[]
  failedRemotes: Array<{ remote: string; error: string }>
  garbageCollectionRun: boolean
  gcError?: string
  beforeSize: number
  afterSize: number
  spaceReclaimed: number
}

export const SCHEDULE_INTERVALS = ['daily', 'weekly', 'monthly'] as const

export type ScheduleInterval = (typeof SCHEDULE_INTERVALS)[number]

export interface ScheduleConfig {
  interval: ScheduleInterval
  logFile?: string
}

export interface BranchNamingConfig {
  requireTicket: boolean
  requirePrefix: boolean
  ticketPattern: string
  allowedPrefixes: string[]
  ignorePatterns: string[]
}

export interface BroomConfig {
  protectedBranches: string[]
  staleDays: number
  dryRun: boolean
  aggressive: boolean
  skipConfirmation: boolean
  verbose: boolean
  json: boolean
  schedule?: ScheduleConfig
  branchNaming?: BranchNamingConfig
}

export type BranchCategory = 'merged' | 'stale' | 'active' | 'protected'

export interface BranchReportEntry {
  name: string
  category: BranchCategory
  lastCommitDate: Date
  lastCommitHash: string
  lastCommitSubject: string
  author?: BranchAuthor
}

export type BranchAgeBucket = '0-7d' | '7-30d' | '30-90d' | '90d+'

export interface BranchAgeHistogramEntry {
  bucket: BranchAgeBucket
  count: number
}

export interface BranchesReport {
  staleDays: number
  counts: {
    total: number
    merged: number
    stale: number
    active: number
    protected: number
  }
  branches: BranchReportEntry[]
  histogram?: BranchAgeHistogramEntry[]
}

export interface ObjectsReport {
  pruneRequested: boolean
  dryRun: boolean
  total: number
  byType: Record<DanglingObjectType, number>
  objects: DanglingObject[]
  pruned: boolean
  removed?: number
  remaining?: number
  fsckError?: string
  postPruneError?: string
  gcError?: string
}
