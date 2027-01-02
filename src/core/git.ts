import { execa, type Options } from 'execa'
import { statSync, readdirSync } from 'fs'
import { isAbsolute, join, resolve } from 'path'
import {
  isDanglingObjectType,
  type BranchAuthor,
  type GitBranch,
  type DanglingObject,
  type UpstreamSyncResult,
} from '../types/index.js'
import { errorMessage } from '../utils/errors.js'
import { CONTROL_CHAR_PATTERN, escapeControlChars } from '../utils/text.js'
import { isValidStaleDays, STALE_DAYS_MESSAGE } from '../utils/stale-days.js'
import { logger } from '../utils/logger.js'

const LOCAL_BRANCH_NAMESPACE = 'refs/heads/'
const WORKTREE_BRANCH_PREFIX = `branch ${LOCAL_BRANCH_NAMESPACE}`
const MISSING_OBJECTS_CHUNK_SIZE = 100_000

type GitOptions = Pick<Options, 'timeout' | 'env' | 'extendEnv' | 'input'> & {
  // Keeps path output exact: execa's own newline stripping is disabled so only Git's single terminator is removed.
  raw?: boolean
  stream?: boolean
}

type GitStream = { subprocess: ReturnType<typeof execa<{ buffer: false }>> }

function git(args: string[], cwd: string | undefined, options: GitOptions & { stream: true }): Promise<GitStream>
function git(args: string[], cwd: string | undefined, options?: GitOptions): Promise<string>
async function git(args: string[], cwd: string | undefined, options: GitOptions = {}): Promise<string | GitStream> {
  const execaOptions = {
    cwd,
    timeout: options.timeout,
    env: options.env,
    extendEnv: options.extendEnv,
    input: options.input,
    ...(options.raw ? { stripFinalNewline: false } : {}),
  }
  // Wrapped because returning a subprocess from an async function would await its exit before iteration.
  if (options.stream) return { subprocess: execa('git', args, { ...execaOptions, buffer: false }) }
  const { stdout } = await execa('git', args, execaOptions)
  return options.raw ? stdout.replace(/\r?\n$/, '') : stdout.trim()
}

function gitRawLine(args: string[], cwd: string | undefined, env?: NodeJS.ProcessEnv): Promise<string> {
  return git(args, cwd, { raw: true, env, extendEnv: env === undefined ? undefined : false })
}

async function gitSucceeds(args: string[], cwd?: string): Promise<boolean> {
  return git(args, cwd).then(() => true, () => false)
}

// Bounds network git calls so a stalled remote cannot wedge a scheduled cycle.
const NETWORK_TIMEOUT_MS = 60_000

const PUTTY_FAMILY_VARIANTS = ['plink', 'putty', 'tortoiseplink']
const SSH_PROBE_TIMEOUT_MS = 10_000
const SSH_PROGRAM_PATTERN = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))/

// PuTTY-family tools use `-batch` rather than OpenSSH's `-o BatchMode=yes`.
// An explicit ssh.variant / GIT_SSH_VARIANT wins over basename detection, as it does in Git.
// OpenSSH's flag goes right after the program so that user options cannot override it (first option wins).
function parseSshCommand(sshCommand: string): { head: string; program: string; rest: string } {
  const match = sshCommand.match(SSH_PROGRAM_PATTERN)
  const matched = match?.[0] ?? ''
  return {
    head: matched.trim(),
    program: match?.[1] ?? match?.[2] ?? match?.[3] ?? '',
    rest: sshCommand.slice(matched.length).trim(),
  }
}

function resolveSshFamily(program: string, variant: string | null): string {
  if (variant && variant !== 'auto') return variant
  return (program.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')
}

// `program` must be one complete shell word (already quoted if needed); it is never reparsed here.
function applySshFamilyFlags(program: string, rest: string, family: string): string {
  if (family === 'simple') return [program, rest].filter(Boolean).join(' ')
  if (PUTTY_FAMILY_VARIANTS.includes(family)) return [program, rest, '-batch'].filter(Boolean).join(' ')
  return [program, '-o BatchMode=yes', rest].filter(Boolean).join(' ')
}

// core.sshCommand is run through a shell, so a GIT_SSH path with spaces or backslashes must be quoted to stay one program.
function quoteShellProgram(program: string): string {
  if (/^[A-Za-z0-9_./:@%+,-]+$/.test(program)) return program
  return `'${program.replace(/'/g, `'\\''`)}'`
}

// Memoized per command and cwd so repeated network calls in one run do not respawn the wrapper.
const sshProbeCache = new Map<string, Promise<boolean>>()

export function clearSshProbeCache(): void {
  sshProbeCache.clear()
}

// Runs the complete command through the shell, as Git does for core.sshCommand, so configured arguments and quoting apply.
// A bare GIT_SSH program is not shell text in Git, so it is executed directly (`direct`) and needs no quoting.
function probeOpenSshCompatible(sshCommand: string, cwd: string | undefined, direct = false): Promise<boolean> {
  const key = `${direct ? 'direct' : 'shell'}\0${cwd ?? ''}\0${sshCommand}`
  let probe = sshProbeCache.get(key)
  if (!probe) {
    const run = direct
      ? execa(sshCommand, ['-G', 'localhost'], { cwd, timeout: SSH_PROBE_TIMEOUT_MS })
      : execa(`${sshCommand} -G localhost`, { shell: true, cwd, timeout: SSH_PROBE_TIMEOUT_MS })
    probe = run.then(() => true, () => false)
    sshProbeCache.set(key, probe)
  }
  return probe
}

// Like Git: basename-recognized families win, otherwise an OpenSSH-compatible wrapper answers `-G`; any other wrapper is "simple".
async function resolveGitSshFamily(sshCommand: string, program: string, variant: string | null, cwd: string | undefined, direct = false): Promise<string> {
  if (variant && variant !== 'auto') return variant
  const basename = resolveSshFamily(program, null)
  if (['ssh', 'simple', ...PUTTY_FAMILY_VARIANTS].includes(basename)) return basename
  if (!program) return 'simple'
  return (await probeOpenSshCompatible(sshCommand, cwd, direct)) ? 'ssh' : 'simple'
}

async function withNoninteractiveSsh(sshCommand: string, variant: string | null, cwd: string | undefined): Promise<string> {
  const { head, program, rest } = parseSshCommand(sshCommand)
  return applySshFamilyFlags(head, rest, await resolveGitSshFamily(sshCommand, program, variant, cwd))
}

// Returns the per-invocation `-c core.sshCommand=` argument pair; only used when GIT_SSH_COMMAND is unset.
async function resolveCoreSshCommandArgs(cwd: string | undefined, variant: string | null): Promise<string[]> {
  const configuredSshCommand = await gitOrNullOnExitOne(['config', '--get', 'core.sshCommand'], cwd)
  if (!configuredSshCommand && process.env.GIT_SSH) {
    const quotedProgram = quoteShellProgram(process.env.GIT_SSH)
    const family = await resolveGitSshFamily(process.env.GIT_SSH, process.env.GIT_SSH, variant, cwd, true)
    const sshCommand = applySshFamilyFlags(quotedProgram, '', family)
    return ['-c', `core.sshCommand=${sshCommand}`]
  }
  return ['-c', `core.sshCommand=${await withNoninteractiveSsh(configuredSshCommand || 'ssh', variant, cwd)}`]
}

// GIT_SSH_COMMAND outranks core.sshCommand, so we avoid setting it unless the user already did.
// Otherwise the noninteractive flag is added to the configured core.sshCommand via a per-invocation `-c`.
async function gitNetwork(args: string[], cwd?: string) {
  const env = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
  }
  const variant = process.env.GIT_SSH_VARIANT || (await gitOrNullOnExitOne(['config', '--get', 'ssh.variant'], cwd))
  const envSshCommand = process.env.GIT_SSH_COMMAND
  const sshArgs = envSshCommand ? [] : await resolveCoreSshCommandArgs(cwd, variant)
  const sshEnv = envSshCommand
    ? { ...env, GIT_SSH_COMMAND: await withNoninteractiveSsh(envSshCommand, variant, cwd) }
    : env
  return git([...sshArgs, ...args], cwd, { timeout: NETWORK_TIMEOUT_MS, env: sshEnv })
}

function stripRefPrefix(ref: string, namespace: string): string {
  return ref.startsWith(namespace) ? ref.slice(namespace.length) : ref
}

// Commit metadata is attacker-controlled; drop control characters so it cannot inject terminal escape sequences.
function sanitizeDisplayText(text: string): string {
  return text.replace(/\t/g, ' ').replace(CONTROL_CHAR_PATTERN, '')
}

export async function isGitRepo(cwd?: string): Promise<boolean> {
  return gitSucceeds(['rev-parse', '--git-dir'], cwd)
}

function resolveFromCwd(path: string, cwd: string | undefined): string {
  return isAbsolute(path) ? path : resolve(cwd ?? process.cwd(), path)
}

export async function getGitPath(path: string, cwd?: string): Promise<string> {
  const gitPath = await git(['rev-parse', '--git-path', path], cwd)
  return resolveFromCwd(gitPath, cwd)
}

// Returns the per-worktree and shared git directories. Rejects when cwd is not a repository or the lookup fails,
// so callers that guard Git metadata fail closed. Queried separately so a path containing a newline cannot be split into two entries.
export async function getGitDirectories(cwd?: string): Promise<string[]> {
  const [absoluteGitDir, commonGitDir] = await Promise.all([
    gitRawLine(['rev-parse', '--absolute-git-dir'], cwd),
    getGitCommonDir(cwd),
  ])
  return [resolveFromCwd(absoluteGitDir, cwd), commonGitDir]
}

// `relativePath` is relative to cwd; a non-zero git exit throws so callers fail closed.
// Recurses into initialized submodules and ignores an inherited GIT_LITERAL_PATHSPECS, which would break the `:(literal)` magic.
// `ignoreCase` uses `:(icase)` because pathspecs ignore core.ignorecase; needed for case-insensitive volumes.
export async function isTrackedPath(
  relativePath: string,
  cwd?: string,
  ignoreCase = false,
): Promise<boolean> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'GIT_LITERAL_PATHSPECS'),
  )
  const magic = ignoreCase ? 'icase,literal' : 'literal'
  const stdout = await gitRawLine(
    ['ls-files', '--cached', '--recurse-submodules', '--', `:(${magic})${relativePath}`],
    cwd,
    env,
  )
  return stdout.length > 0
}

async function getGitCommonDir(cwd?: string): Promise<string> {
  const commonGitDir = await gitRawLine(['rev-parse', '--git-common-dir'], cwd)
  return resolveFromCwd(commonGitDir, cwd)
}

// Only exit code 1 maps to null; other failures throw so callers fail closed.
async function gitOrNullOnExitOne(args: string[], cwd?: string): Promise<string | null> {
  try {
    return await git(args, cwd)
  } catch (error) {
    if ((error as { exitCode?: number }).exitCode === 1) return null
    throw error
  }
}

// Resolves a ref to its SHA, or null when it does not exist.
function readRefSha(ref: string, cwd?: string): Promise<string | null> {
  return gitOrNullOnExitOne(['rev-parse', '--verify', '--quiet', ref], cwd)
}

// Returns null only for detached HEAD.
export async function getCurrentBranch(cwd?: string): Promise<string | null> {
  const ref = await gitOrNullOnExitOne(['symbolic-ref', '--quiet', 'HEAD'], cwd)
  if (ref === null) return null
  return ref.startsWith(LOCAL_BRANCH_NAMESPACE) ? stripRefPrefix(ref, LOCAL_BRANCH_NAMESPACE) : null
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$/

// Malformed records fall back to an epoch date and no `tipSha`; the clean command relies on the missing tipSha to fail closed.
export async function getLocalBranches(cwd?: string): Promise<GitBranch[]> {
  const records = await readForEachRefRecords(
    '%(refname)%00%(committerdate:iso8601)%00%(objectname:short)%00%(objectname)%00%(subject)',
    LOCAL_BRANCH_NAMESPACE,
    cwd,
  )

  return records.map(([name = '', date = '', lastCommitHash = '', tipSha = '', subject = '']) => {
    if (!ISO_DATE_PATTERN.test(date) || !lastCommitHash || !tipSha) {
      return { name, lastCommitDate: new Date(0), lastCommitHash: '', lastCommitSubject: '' }
    }
    return {
      name,
      lastCommitDate: new Date(date),
      lastCommitHash,
      tipSha,
      lastCommitSubject: sanitizeDisplayText(subject).trimStart(),
    }
  })
}

function splitGitLines(output: string): string[] {
  return output.split('\n').filter((line) => line.trim() !== '')
}

// Each record's fields follow the format order; records with an empty first field are dropped.
async function readForEachRefFields(format: string, pattern: string, cwd?: string, extraArgs: string[] = []): Promise<string[][]> {
  const output = await git(['for-each-ref', ...extraArgs, `--format=${format}`, pattern], cwd)
  return splitGitLines(output)
    .map((line) => line.split('\0'))
    .filter((fields) => fields[0])
}

// Each record's first field is the ref with `namespace` stripped; remaining fields follow the format order.
async function readForEachRefRecords(format: string, namespace: string, cwd?: string, extraArgs: string[] = []): Promise<string[][]> {
  const records = await readForEachRefFields(format, namespace, cwd, extraArgs)
  return records.map((fields) => [stripRefPrefix(fields[0]!, namespace), ...fields.slice(1)])
}

export async function getBranchAuthors(cwd?: string): Promise<Map<string, BranchAuthor>> {
  const records = await readForEachRefRecords('%(refname)%00%(authorname)%00%(authoremail)%00', LOCAL_BRANCH_NAMESPACE, cwd)
  const authors = new Map<string, BranchAuthor>()

  for (const [name = '', authorName = '', authorEmail = ''] of records) {
    authors.set(name, {
      name: sanitizeDisplayText(authorName),
      email: sanitizeDisplayText(authorEmail.replace(/^<|>$/g, '')),
    })
  }
  return authors
}

export async function getMergedBranches(cwd?: string): Promise<string[]> {
  // An unborn HEAD (no commits yet) makes `git branch --merged` fail, so there is nothing merged.
  const head = await readRefSha('HEAD', cwd)
  if (!head) return []
  // Plumbing output is not affected by color.ui and carries no current/worktree markers.
  const records = await readForEachRefRecords('%(refname)', LOCAL_BRANCH_NAMESPACE, cwd, ['--merged=HEAD'])
  return records.map(([name = '']) => name)
}

// Remote names come from repo-controlled config; a leading '-' would be parsed by git as an option.
function assertSafeRemoteName(remote: string): void {
  if (remote.startsWith('-')) throw new Error(`unsafe remote name "${remote}"`)
}

// Logs failures to stderr (keeping JSON stdout intact) and returns `fallback` instead of throwing.
async function runRemoteOperation<T>(
  remote: string,
  describe: string,
  fallback: T,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    assertSafeRemoteName(remote)
    return await operation()
  } catch (error) {
    logger.error(`Could not ${describe}: ${escapeControlChars(errorMessage(error))}`)
    return fallback
  }
}

async function listRemoteHeads(remote: string, cwd?: string): Promise<Map<string, string> | null> {
  // null makes the caller treat the branch as unsynced.
  const safeRemote = escapeControlChars(remote)
  return runRemoteOperation(remote, `list heads for remote "${safeRemote}"`, null, async () => {
    const output = await gitNetwork(['ls-remote', '--heads', '--', remote], cwd)
    const heads = new Map<string, string>()
    for (const line of splitGitLines(output)) {
      const [sha = '', ref = ''] = line.split('\t')
      if (sha && ref) heads.set(ref, sha)
    }
    return heads
  })
}

// Exit 1 means not an ancestor; other failures (e.g. missing object) fail closed.
async function isAncestor(ancestor: string, descendant: string, cwd?: string): Promise<boolean> {
  return gitSucceeds(['merge-base', '--is-ancestor', ancestor, descendant], cwd)
}

async function hasCommit(sha: string, cwd?: string): Promise<boolean> {
  return gitSucceeds(['cat-file', '-e', `${sha}^{commit}`], cwd)
}

// `--refmap=` leaves remote-tracking refs untouched; `--no-write-fetch-head` preserves the user's FETCH_HEAD;
// `--recurse-submodules=no` stops submodules from being fetched during this dry-run-safe ancestry check.
async function fetchRemoteRefs(remote: string, remoteRefs: string[], cwd?: string): Promise<void> {
  const safeRemote = escapeControlChars(remote)
  await runRemoteOperation(remote, `fetch ${remoteRefs.join(', ')} from remote "${safeRemote}"`, undefined, async () => {
    await gitNetwork(
      [
        'fetch',
        '--no-tags',
        '--quiet',
        '--refmap=',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        '--',
        remote,
        ...remoteRefs,
      ],
      cwd,
    )
  })
}

interface UpstreamCandidate {
  name: string
  sha: string
  remote: string
  remoteRef: string
  // Local remote-tracking ref (e.g. refs/remotes/origin/feature), used when not fetching.
  trackingRef: string
}

type ResolvedUpstreamCandidate = UpstreamCandidate & { remoteSha: string }

// Local upstreams (remote '.') are not pushed and are excluded.
function collectUpstreamCandidates(records: string[][]): UpstreamCandidate[] {
  const candidates: UpstreamCandidate[] = []
  for (const [name = '', sha = '', remote = '', remoteRef = '', track = '', trackingRef = ''] of records) {
    if (!name || !sha || !remote || remote === '.' || !remoteRef) continue
    if (track.includes('ahead') || track.includes('gone')) continue
    candidates.push({ name, sha, remote, remoteRef, trackingRef })
  }
  return candidates
}

const remoteRefKey = (remote: string, remoteRef: string) => `${remote}\0${remoteRef}`

// Fetches, in one batch per remote, the remote refs whose tip is not present locally.
// Returns the keys of the refs that were fetched so callers can recheck only those.
async function fetchMissingRemoteRefs(
  candidates: ResolvedUpstreamCandidate[],
  cwd?: string,
): Promise<Set<string>> {
  const missingByRemote = new Map<string, Set<string>>()
  const fetchedKeys = new Set<string>()
  for (const { remote, remoteRef, remoteSha } of candidates) {
    if (await hasCommit(remoteSha, cwd)) continue
    const refs = missingByRemote.get(remote) ?? new Set<string>()
    refs.add(remoteRef)
    missingByRemote.set(remote, refs)
    fetchedKeys.add(remoteRefKey(remote, remoteRef))
  }

  // One fetch per remote avoids a network round-trip (or timeout) per branch.
  for (const [remote, refs] of missingByRemote) {
    await fetchRemoteRefs(remote, [...refs], cwd)
  }
  return fetchedKeys
}

interface UpstreamSyncOptions {
  // When false, never fetch: remote tips absent locally count as unsynced. Used by dry-run.
  allowFetch?: boolean
  // Remotes already loaded by the caller; when omitted, `git remote` is queried.
  knownRemotes?: string[]
}

// Keyed by full refname: custom fetch refspecs may place tracking refs outside refs/remotes/.
async function readTrackingTips(cwd?: string): Promise<Map<string, string>> {
  const records = await readForEachRefFields('%(refname)%00%(objectname)', 'refs/', cwd)
  const tips = new Map<string, string>()
  for (const [ref = '', sha = ''] of records) {
    if (sha) tips.set(ref, sha)
  }
  return tips
}

interface TipResolution {
  resolved: ResolvedUpstreamCandidate[]
  unverified: Set<string>
}

// Live tips from `git ls-remote`; candidates without a live remote tip are dropped.
async function resolveLiveRemoteTips(
  candidates: UpstreamCandidate[],
  cwd?: string,
): Promise<ResolvedUpstreamCandidate[]> {
  const remoteHeads = new Map<string, Map<string, string> | null>()
  for (const { remote } of candidates) {
    if (!remoteHeads.has(remote)) remoteHeads.set(remote, await listRemoteHeads(remote, cwd))
  }
  return candidates.flatMap((c): ResolvedUpstreamCandidate[] => {
    const remoteSha = remoteHeads.get(c.remote)?.get(c.remoteRef)
    return remoteSha ? [{ ...c, remoteSha }] : []
  })
}

// No network: the local remote-tracking ref stands in for the live tip, so it may lag the remote.
// The post-confirmation run re-checks live tips before anything is deleted.
async function resolveTrackingRemoteTips(candidates: UpstreamCandidate[], cwd?: string): Promise<TipResolution> {
  const trackingTips = await readTrackingTips(cwd)
  const resolved: ResolvedUpstreamCandidate[] = []
  const unverified = new Set<string>()
  for (const c of candidates) {
    const remoteSha = trackingTips.get(c.trackingRef)
    if (remoteSha) resolved.push({ ...c, remoteSha })
    else unverified.add(c.name)
  }
  return { resolved, unverified }
}

// `synced`: branches whose local tip is reachable from the live tip of their upstream on the remote.
// `unverified`: branches left unsynced only because their remote tip is absent locally (no fetch).
export async function getUpstreamSyncedBranches(
  cwd?: string,
  { allowFetch = true, knownRemotes: providedRemotes }: UpstreamSyncOptions = {},
): Promise<UpstreamSyncResult> {
  const records = await readForEachRefRecords(
    '%(refname)%00%(objectname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:track)%00%(upstream)',
    LOCAL_BRANCH_NAMESPACE,
    cwd,
  )
  // Only remotes configured in the repo are trusted; anything else is never passed to git.
  const knownRemotes = new Set(providedRemotes ?? (await getRemotes(cwd)))
  const candidates = collectUpstreamCandidates(records).filter((c) => knownRemotes.has(c.remote))

  const synced = new Set<string>()
  const tracking = allowFetch ? undefined : await resolveTrackingRemoteTips(candidates, cwd)
  const resolved = tracking ? tracking.resolved : await resolveLiveRemoteTips(candidates, cwd)
  const unverified = tracking?.unverified ?? new Set<string>()

  // Refs verified present locally need no recheck; without fetching, every tip must be verified here.
  const fetchedKeys = allowFetch ? await fetchMissingRemoteRefs(resolved, cwd) : new Set<string>()

  for (const { name, sha, remote, remoteRef, remoteSha } of resolved) {
    const needsCheck = !allowFetch || fetchedKeys.has(remoteRefKey(remote, remoteRef))
    if (needsCheck && !(await hasCommit(remoteSha, cwd))) {
      if (!allowFetch) unverified.add(name)
      continue
    }
    if (await isAncestor(sha, remoteSha, cwd)) synced.add(name)
  }
  return { synced, unverified }
}

export async function getWorktreeBranches(cwd?: string): Promise<string[]> {
  const output = await git(['worktree', 'list', '--porcelain'], cwd)
  return splitGitLines(output)
    .filter((line) => line.startsWith(WORKTREE_BRANCH_PREFIX))
    .map((line) => line.slice(WORKTREE_BRANCH_PREFIX.length))
}

function staleCutoff(days: number): Date {
  if (!isValidStaleDays(days)) {
    throw new Error(`Invalid stale days value: ${days}. ${STALE_DAYS_MESSAGE}`)
  }
  const cutoff = new Date()
  cutoff.setDate(cutoff.getDate() - days)
  return cutoff
}

export interface BranchState {
  localBranches: GitBranch[]
  mergedNames: Set<string>
  staleNames: Set<string>
}

export interface BranchStateReaders {
  getLocalBranches: (cwd?: string) => Promise<GitBranch[]>
  getMergedBranches: (cwd?: string) => Promise<string[]>
}

export async function composeBranchState(
  readers: BranchStateReaders,
  staleDays: number,
  cwd?: string,
): Promise<BranchState> {
  const cutoff = staleCutoff(staleDays)
  const [localBranches, mergedBranches] = await Promise.all([
    readers.getLocalBranches(cwd),
    readers.getMergedBranches(cwd),
  ])
  const mergedNames = new Set(mergedBranches)
  const staleNames = new Set(
    localBranches.filter((b) => b.lastCommitDate < cutoff).map((b) => b.name),
  )
  return { localBranches, mergedNames, staleNames }
}

export function loadBranchState(staleDays: number, cwd?: string): Promise<BranchState> {
  return composeBranchState({ getLocalBranches, getMergedBranches }, staleDays, cwd)
}

// Streams lines so huge fsck outputs (one line per dangling object) are never buffered whole.
async function parseUnreachableObjects(lines: AsyncIterable<string> | Iterable<string>): Promise<DanglingObject[]> {
  const objects: DanglingObject[] = []
  for await (const line of lines) {
    const match = line.match(/^unreachable\s+(\w+)\s+(\w+)$/)
    if (!match) continue
    const type = match[1]!
    if (!isDanglingObjectType(type)) continue
    objects.push({ type, hash: match[2]! })
  }
  return objects
}

// A non-zero fsck exit can mean corruption even when unreachable objects were printed,
// so errors propagate rather than being treated as a successful partial scan.
export async function getDanglingObjects(cwd?: string): Promise<DanglingObject[]> {
  const { subprocess } = await git(['fsck', '--unreachable', '--no-reflogs'], cwd, { stream: true })
  const objects = await parseUnreachableObjects(subprocess.iterable())
  await subprocess
  return objects
}

export type DanglingObjectsResult = { objects: DanglingObject[]; error?: string }

export function withDanglingResult(
  getObjects: (cwd?: string) => Promise<DanglingObject[]>,
): (cwd?: string) => Promise<DanglingObjectsResult> {
  return async (cwd) => {
    try {
      return { objects: await getObjects(cwd) }
    } catch (error) {
      return { objects: [], error: errorMessage(error) }
    }
  }
}

export function getDanglingObjectsResult(cwd?: string): Promise<DanglingObjectsResult> {
  return withDanglingResult(getDanglingObjects)(cwd)
}

// Batched via `cat-file --batch-check` so large prunes don't spawn one process per object.
// Only lines reported as `missing` count as absent; command or repository failures throw.
// Chunked so each invocation's stdout (one `missing` line per removed object) stays far below execa's maxBuffer.
export async function findMissingObjects(hashes: string[], cwd?: string, chunkSize = MISSING_OBJECTS_CHUNK_SIZE): Promise<Set<string>> {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('chunkSize must be a positive integer')
  const missing = new Set<string>()
  for (let start = 0; start < hashes.length; start += chunkSize) {
    const chunk = hashes.slice(start, start + chunkSize)
    const stdout = await git(['cat-file', '--batch-check'], cwd, {
      input: `${chunk.join('\n')}\n`,
    })
    for (const line of splitGitLines(stdout)) {
      const match = line.match(/^(\S+) missing$/)
      if (match) missing.add(match[1]!)
    }
  }
  return missing
}

export async function getRemotes(cwd?: string): Promise<string[]> {
  try {
    const output = await git(['remote'], cwd)
    return splitGitLines(output)
  } catch {
    return []
  }
}

export async function getGitDirSize(cwd?: string): Promise<number> {
  return dirSize(await getGitCommonDir(cwd))
}

function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

function dirSize(dir: string): number {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let size = 0
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    size += entry.isDirectory() ? dirSize(fullPath) : fileSizeOrZero(fullPath)
  }
  return size
}

// Compare-and-delete: git refuses the update if the branch tip no longer equals expectedSha.
// `update-ref -d` skips git's checked-out checks, so revalidate those at deletion time.
async function isBranchCheckedOut(branch: string, cwd?: string): Promise<boolean> {
  const [currentBranch, worktreeBranches] = await Promise.all([
    getCurrentBranch(cwd),
    getWorktreeBranches(cwd),
  ])
  return currentBranch === branch || worktreeBranches.includes(branch)
}

function unreferencedTipError(ref: string, expectedSha: string, newValue: string, summary: string): Error {
  return new Error(
    `${summary} ` +
      `previous tip ${expectedSha} is no longer referenced ` +
      `(after switching away from it, recover with: git update-ref --no-deref ${quoteShellProgram(ref)} ${expectedSha} ${newValue})`,
  )
}

export async function deleteBranch(branch: string, expectedSha: string, cwd?: string): Promise<void> {
  if (await isBranchCheckedOut(branch, cwd)) {
    throw new Error('branch is checked out in a worktree')
  }
  const ref = `${LOCAL_BRANCH_NAMESPACE}${branch}`
  // --no-deref keeps a symbolic branch from resolving to, and deleting, its target.
  await git(['update-ref', '--no-deref', '-d', ref, expectedSha], cwd)
  // A checkout can land between the pre-check and the delete. Leave whatever now occupies the branch untouched
  // and report how to recover the old tip (CAS update; the zero OID means "must not exist").
  if (await isBranchCheckedOut(branch, cwd)) {
    const recreatedSha = await readRefSha(ref, cwd)
    if (recreatedSha !== null) {
      throw recreatedSha === expectedSha
        ? new Error(
            `branch became checked out and was recreated at the same tip ${expectedSha} during deletion; left it untouched.`,
          )
        : unreferencedTipError(
            ref,
            expectedSha,
            recreatedSha,
            `branch became checked out and was recreated at ${recreatedSha} during deletion;`,
          )
    }
    throw unreferencedTipError(
      ref,
      expectedSha,
      '0'.repeat(expectedSha.length),
      'branch became checked out as an unborn branch during deletion; left it untouched.',
    )
  }
  // A concurrent process may have recreated the branch without checking it out. Its config (upstream tracking)
  // belongs to the new branch, so leave it untouched.
  const recreatedSha = await readRefSha(ref, cwd)
  if (recreatedSha !== null) {
    throw new Error(
      recreatedSha === expectedSha
        ? `branch was recreated at the same tip ${expectedSha} during deletion; left it untouched.`
        : `branch was recreated at ${recreatedSha} during deletion; left it untouched. ` +
            `previous tip ${expectedSha} is no longer referenced ` +
            `(recover with: git update-ref --no-deref ${quoteShellProgram(ref)} ${expectedSha} ${recreatedSha})`,
    )
  }
  // Mirror `git branch -D`, which also removes the branch's config section; ignore when absent.
  await git(['config', '--remove-section', `branch.${branch}`], cwd).catch(() => undefined)
}

export async function pruneRemote(remote: string, cwd?: string): Promise<void> {
  assertSafeRemoteName(remote)
  await gitNetwork(['remote', 'prune', '--', remote], cwd)
}

// Unreachable objects keep Git's gc.pruneExpire grace period so objects written by concurrent Git processes survive.
export async function garbageCollect(aggressive = false, cwd?: string): Promise<void> {
  const args = ['gc']
  if (aggressive) args.push('--aggressive')
  await git(args, cwd)
}
