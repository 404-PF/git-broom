import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

vi.mock('execa', () => ({
  execa: vi.fn(),
}))

import { execa } from 'execa'
import { deleteBranch, getCurrentBranch, garbageCollect, getBranchAuthors, getDanglingObjects, getGitDirSize, getGitPath, getLocalBranches, getMergedBranches, getUpstreamSyncedBranches, getWorktreeBranches, loadBranchState, pruneRemote } from './git.js'

// Mocks execa as git: strips the per-invocation `-c` prefix and answers `config` lookups for core.sshCommand and ssh.variant (unset by default).
function gitMock(handler: (args: string[]) => unknown, configuredSshCommand: string | null = null, configuredVariant: string | null = null) {
  return async (_cmd: string, rawArgs: string[]) => {
    const args = rawArgs[0] === '-c' ? rawArgs.slice(2) : rawArgs
    if (args[0] === 'config') {
      const value = args[2] === 'ssh.variant' ? configuredVariant : configuredSshCommand
      if (value === null) throw Object.assign(new Error('unset'), { exitCode: 1 })
      return { stdout: value }
    }
    return handler(args)
  }
}

describe('network git calls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('bounds remote prune with a timeout and disables credential and SSH prompts', async () => {
    const original = { command: process.env.GIT_SSH_COMMAND, variant: process.env.GIT_SSH_VARIANT }
    delete process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_VARIANT
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' })) as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', 'core.sshCommand=ssh -o BatchMode=yes', 'remote', 'prune', 'origin'],
        expect.objectContaining({
          cwd: '/repo',
          timeout: expect.any(Number),
          env: expect.objectContaining({
            GIT_TERMINAL_PROMPT: '0',
            GIT_ASKPASS: '',
            SSH_ASKPASS: '',
          }),
        }),
      )
    } finally {
      if (original.command !== undefined) process.env.GIT_SSH_COMMAND = original.command
      if (original.variant !== undefined) process.env.GIT_SSH_VARIANT = original.variant
    }
  })

  it('honors a configured core.sshCommand by inserting BatchMode after its program instead of overriding it', async () => {
    const original = process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_COMMAND
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), '/opt/custom-ssh --proxy') as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', 'core.sshCommand=/opt/custom-ssh -o BatchMode=yes --proxy', 'remote', 'prune', 'origin'],
        expect.objectContaining({ env: expect.not.objectContaining({ GIT_SSH_COMMAND: expect.anything() }) }),
      )
    } finally {
      if (original !== undefined) process.env.GIT_SSH_COMMAND = original
    }
  })

  it('places BatchMode before user options so a conflicting BatchMode=no cannot win', async () => {
    const original = process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_COMMAND
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), 'ssh -o BatchMode=no') as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', 'core.sshCommand=ssh -o BatchMode=yes -o BatchMode=no', 'remote', 'prune', 'origin'],
        expect.anything(),
      )
    } finally {
      if (original !== undefined) process.env.GIT_SSH_COMMAND = original
    }
  })

  it('uses -batch instead of -o BatchMode=yes for PuTTY-family configured commands', async () => {
    const original = process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_COMMAND
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), '"C:\\Program Files\\PuTTY\\plink.exe" -v') as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', 'core.sshCommand="C:\\Program Files\\PuTTY\\plink.exe" -v -batch', 'remote', 'prune', 'origin'],
        expect.anything(),
      )
    } finally {
      if (original === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = original
    }
  })

  it('recognizes single-quoted PuTTY-family executables', async () => {
    const original = process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_COMMAND
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), "'/usr/bin/plink' -v") as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', "core.sshCommand='/usr/bin/plink' -v -batch", 'remote', 'prune', 'origin'],
        expect.anything(),
      )
    } finally {
      if (original !== undefined) process.env.GIT_SSH_COMMAND = original
    }
  })

  it('lets an explicit ssh.variant=plink override the basename of a wrapper', async () => {
    const original = { command: process.env.GIT_SSH_COMMAND, variant: process.env.GIT_SSH_VARIANT }
    delete process.env.GIT_SSH_COMMAND
    delete process.env.GIT_SSH_VARIANT
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), '/opt/company-ssh', 'plink') as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['-c', 'core.sshCommand=/opt/company-ssh -batch', 'remote', 'prune', 'origin'],
        expect.anything(),
      )
    } finally {
      if (original.command !== undefined) process.env.GIT_SSH_COMMAND = original.command
      if (original.variant !== undefined) process.env.GIT_SSH_VARIANT = original.variant
    }
  })

  it('lets GIT_SSH_VARIANT override the basename of GIT_SSH_COMMAND', async () => {
    const original = { command: process.env.GIT_SSH_COMMAND, variant: process.env.GIT_SSH_VARIANT }
    process.env.GIT_SSH_COMMAND = '/usr/local/bin/plink'
    process.env.GIT_SSH_VARIANT = 'ssh'
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' })) as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['remote', 'prune', 'origin'],
        expect.objectContaining({
          env: expect.objectContaining({ GIT_SSH_COMMAND: '/usr/local/bin/plink -o BatchMode=yes' }),
        }),
      )
    } finally {
      if (original.command === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = original.command
      if (original.variant === undefined) delete process.env.GIT_SSH_VARIANT
      else process.env.GIT_SSH_VARIANT = original.variant
    }
  })

  it('applies the variant-aware flag to GIT_SSH_COMMAND from the environment', async () => {
    const original = process.env.GIT_SSH_COMMAND
    process.env.GIT_SSH_COMMAND = '/usr/local/bin/tortoiseplink'
    try {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' })) as any)

      await pruneRemote('origin', '/repo')

      expect(execa).toHaveBeenCalledWith(
        'git',
        ['remote', 'prune', 'origin'],
        expect.objectContaining({
          env: expect.objectContaining({ GIT_SSH_COMMAND: '/usr/local/bin/tortoiseplink -batch' }),
        }),
      )
    } finally {
      if (original === undefined) delete process.env.GIT_SSH_COMMAND
      else process.env.GIT_SSH_COMMAND = original
    }
  })
})

describe('getUpstreamSyncedBranches', () => {
  const forEachRef = [
    'refs/heads/pushed\0aaa\0origin\0refs/heads/pushed\0',
    'refs/heads/force-pushed\0bbb\0origin\0refs/heads/force-pushed\0',
    'refs/heads/local-upstream\0ccc\0.\0refs/heads/main\0',
  ].join('\n')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('counts only branches whose tip is an ancestor of the live remote tip, and skips local upstreams', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed\nfff\trefs/heads/force-pushed' }
      if (args[0] === 'cat-file') return { stdout: '' }
      if (args[0] === 'merge-base') {
        if (args[2] === 'aaa' && args[3] === 'ppp') return { stdout: '' }
        throw new Error('not an ancestor')
      }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const synced = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual(['pushed'])
    const calls = vi.mocked(execa).mock.calls.map((c) => (c[1] as string[]).join(' '))
    expect(calls.some((c) => c.includes('ls-remote --heads .'))).toBe(false)
  })

  it('fetches a remote tip missing locally before checking ancestry', async () => {
    let fetched = false
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed' }
      if (args[0] === 'cat-file') {
        if (fetched) return { stdout: '' }
        throw new Error('missing object')
      }
      if (args[0] === 'fetch') {
        expect(args).toEqual([
          'fetch',
          '--no-tags',
          '--quiet',
          '--refmap=',
          '--no-write-fetch-head',
          '--recurse-submodules=no',
          'origin',
          'refs/heads/pushed',
        ])
        fetched = true
        return { stdout: '' }
      }
      if (args[0] === 'merge-base') {
        if (fetched && args[2] === 'aaa' && args[3] === 'ppp') return { stdout: '' }
        throw new Error('not an ancestor')
      }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const synced = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual(['pushed'])
  })

  it('batches missing remote tips for a remote into a single fetch', async () => {
    let fetched = false
    const fetchCalls: string[][] = []
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed\nfff\trefs/heads/force-pushed' }
      if (args[0] === 'cat-file') {
        if (fetched) return { stdout: '' }
        throw new Error('missing object')
      }
      if (args[0] === 'fetch') {
        fetchCalls.push(args)
        fetched = true
        return { stdout: '' }
      }
      if (args[0] === 'merge-base') {
        if (fetched && args[2] === 'aaa' && args[3] === 'ppp') return { stdout: '' }
        throw new Error('not an ancestor')
      }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const synced = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual(['pushed'])
    expect(fetchCalls).toEqual([
      [
        'fetch',
        '--no-tags',
        '--quiet',
        '--refmap=',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        'origin',
        'refs/heads/pushed',
        'refs/heads/force-pushed',
      ],
    ])
  })

  it('fails closed when the remote tip cannot be fetched', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed' }
      if (args[0] === 'cat-file') throw new Error('missing object')
      if (args[0] === 'fetch') throw new Error('network down')
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const synced = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual([])
  })

  it('never fetches when allowFetch is false, treating a missing remote tip as unsynced', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed' }
      if (args[0] === 'cat-file') throw new Error('missing object')
      if (args[0] === 'merge-base') throw new Error('missing object')
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const unverified = new Set<string>()
    const synced = await getUpstreamSyncedBranches('/repo', { allowFetch: false, unverified })

    expect([...synced]).toEqual([])
    expect([...unverified]).toEqual(['pushed'])
    const calls = vi.mocked(execa).mock.calls.map((c) => (c[1] as string[]).join(' '))
    expect(calls.some((c) => c.startsWith('fetch'))).toBe(false)
  })
})


describe('getLocalBranches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('parses a normal record', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: `refs/heads/feature/x\x002024-01-02 03:04:05 +0000\x00abc1234\x00${'a'.repeat(40)}\x00Add thing`,
    } as any)

    expect(await getLocalBranches('/repo')).toEqual([
      {
        name: 'feature/x',
        lastCommitDate: new Date('2024-01-02 03:04:05 +0000'),
        lastCommitHash: 'abc1234',
        tipSha: 'a'.repeat(40),
        lastCommitSubject: 'Add thing',
      },
    ])
  })

  it('falls back to epoch date and omits tipSha for a malformed record', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: 'refs/heads/broken\x00not-a-date\x00abc1234\x00' + 'a'.repeat(40) + '\x00subject',
    } as any)

    const [result] = await getLocalBranches('/repo')

    expect(result).toEqual({
      name: 'broken',
      lastCommitDate: new Date(0),
      lastCommitHash: '',
      lastCommitSubject: '',
    })
    expect(result).not.toHaveProperty('tipSha')
  })

  it('omits tipSha for a record missing the object name', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: 'refs/heads/short\x002024-01-02 03:04:05 +0000\x00abc1234',
    } as any)

    const [result] = await getLocalBranches('/repo')

    expect(result).toMatchObject({ name: 'short', lastCommitDate: new Date(0), lastCommitHash: '' })
    expect(result).not.toHaveProperty('tipSha')
  })

  it('strips escape sequences from commit subjects', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: `refs/heads/evil\x002024-01-01 00:00:00 +0000\x00abc1234\x00${'a'.repeat(40)}\x00safe\u001b]0;PWNED\u0007 \u001b[2J evil`,
    } as any)

    const [result] = await getLocalBranches('/repo')
    expect(result?.lastCommitSubject).toBe('safe]0;PWNED [2J evil')
  })

  it('keeps word breaks when a subject contains tabs', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: `refs/heads/feat\x002024-01-01 00:00:00 +0000\x00abc1234\x00${'a'.repeat(40)}\x00fix\tparser`,
    } as any)

    const [result] = await getLocalBranches('/repo')
    expect(result?.lastCommitSubject).toBe('fix parser')
  })

  it('trims leading whitespace from commit subjects', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: `refs/heads/feat\x002024-01-01 00:00:00 +0000\x00abc1234\x00${'a'.repeat(40)}\x00  Add thing`,
    } as any)

    const [result] = await getLocalBranches('/repo')
    expect(result?.lastCommitSubject).toBe('Add thing')
  })

  it('parses a last-sorting ref with an empty subject instead of falling back to epoch', async () => {
    vi.mocked(execa).mockResolvedValue({
      stdout: [
        `refs/heads/aaa\x002026-01-01 10:00:00 +0000\x001111111\x00${'c'.repeat(40)}\x00fix things`,
        `refs/heads/zz-empty\x002026-02-02 10:00:00 +0000\x002222222\x00${'d'.repeat(40)}\x00`,
      ].join('\n'),
    } as any)

    const branches = await getLocalBranches('/repo')

    expect(branches).toEqual([
      expect.objectContaining({ name: 'aaa', lastCommitSubject: 'fix things', tipSha: 'c'.repeat(40) }),
      {
        name: 'zz-empty',
        lastCommitDate: new Date('2026-02-02 10:00:00 +0000'),
        lastCommitHash: '2222222',
        tipSha: 'd'.repeat(40),
        lastCommitSubject: '',
      },
    ])
  })
})

describe('loadBranchState', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('derives stale names from last commit date and merged names from git branch --merged', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') {
        return {
          stdout: [
            'refs/heads/main\x002020-01-01 00:00:00 +0000\x00aaaaaaa\x00' + 'a'.repeat(40) + '\x00old work',
            'refs/heads/fresh\x002099-01-01 00:00:00 +0000\x00bbbbbbb\x00' + 'b'.repeat(40) + '\x00new work',
          ].join('\n'),
        }
      }
      return { stdout: '* main\n  old-merged' }
    }) as any)

    const state = await loadBranchState(90, '/repo')

    expect([...state.staleNames]).toEqual(['main'])
    expect([...state.mergedNames]).toEqual(['main', 'old-merged'])
    expect(state.localBranches.map((b) => b.name)).toEqual(['main', 'fresh'])
  })

  it('resolves in a repo with no commits', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: '' }
      if (args[0] === 'rev-parse') throw Object.assign(new Error('fatal: Needed a single revision'), { exitCode: 1 })
      throw new Error('fatal: malformed object name HEAD')
    }) as any)

    const state = await loadBranchState(90, '/repo')

    expect(state.localBranches).toEqual([])
    expect([...state.mergedNames]).toEqual([])
  })
})


describe('getMergedBranches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('strips current (*) and worktree (+) markers from merged branch names', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: '* main\n+ feature/in-worktree\n  feature/merged' } as any)

    expect(await getMergedBranches('/repo')).toEqual(['main', 'feature/in-worktree', 'feature/merged'])
  })

  it('ignores the detached HEAD pseudo-entry in merged branch output', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: '* (HEAD detached at b35b641)\n  feature\n  master\n  old' } as any)

    expect(await getMergedBranches('/repo')).toEqual(['feature', 'master', 'old'])
  })

  it('returns [] and skips branch --merged when HEAD is unborn (empty repo)', async () => {
    vi.mocked(execa).mockImplementation((async (_cmd: string, args: string[]) => {
      if (args[0] === 'rev-parse') throw Object.assign(new Error('fatal: Needed a single revision'), { exitCode: 1 })
      if (args[0] === 'branch') throw new Error('fatal: malformed object name HEAD')
      return { stdout: '' }
    }) as any)

    expect(await getMergedBranches('/repo')).toEqual([])
  })

  it('rethrows rev-parse failures other than an unborn HEAD', async () => {
    vi.mocked(execa).mockImplementation((async (_cmd: string, args: string[]) => {
      if (args[0] === 'rev-parse') throw Object.assign(new Error('fatal: not a git repository'), { exitCode: 128 })
      return { stdout: '' }
    }) as any)

    await expect(getMergedBranches('/not-a-repo')).rejects.toThrow('not a git repository')
    expect(vi.mocked(execa).mock.calls.some((c) => (c[1] as string[])[0] === 'branch')).toBe(false)
  })
})

describe('getWorktreeBranches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns only branches checked out in worktrees, ignoring detached and bare entries', async () => {
    const stdout = [
      'worktree /repo',
      'HEAD 1111111',
      'branch refs/heads/main',
      '',
      'worktree /repo-detached',
      'HEAD 2222222',
      'detached',
      '',
      'worktree /repo.git',
      'bare',
      '',
      'worktree /repo-feature',
      'HEAD 3333333',
      'branch refs/heads/feature/x',
    ].join('\n')
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    expect(await getWorktreeBranches('/repo')).toEqual(['main', 'feature/x'])
  })
})

describe('getLocalBranches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps the full tip SHA when the commit subject is empty', async () => {
    const sha = 'a'.repeat(40)
    const stdout = `refs/heads/old\x002020-01-01 00:00:00 +0000\x00aaaaaaa\x00${sha}\x00`
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    const [branch] = await getLocalBranches('/repo')
    expect(branch).toMatchObject({ name: 'old', lastCommitHash: 'aaaaaaa', tipSha: sha, lastCommitSubject: '' })
  })
})

describe('getBranchAuthors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('strips refs/heads/ so a same-named tag does not change the branch name', async () => {
    const stdout = 'refs/heads/main\0Alice\0<alice@example.com>\0'
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    const authors = await getBranchAuthors('/repo')
    const args = vi.mocked(execa).mock.calls[0]![1] as string[]
    expect(args).toContain('--format=%(refname)%00%(authorname)%00%(authoremail)%00')
    expect(authors.get('main')).toEqual({ name: 'Alice', email: 'alice@example.com' })
    expect(authors.has('heads/main')).toBe(false)
  })

  it('maps every branch to its author, not just the first', async () => {
    const stdout = 'refs/heads/bot/issue-6\0Bot\0<bot@example.com>\0\nrefs/heads/main\0Alice\0<alice@example.com>\0\nrefs/heads/dev\0Bob\0<bob@example.com>\0'
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    const authors = await getBranchAuthors('/repo')
    expect(authors.get('bot/issue-6')).toEqual({ name: 'Bot', email: 'bot@example.com' })
    expect(authors.get('main')).toEqual({ name: 'Alice', email: 'alice@example.com' })
    expect(authors.get('dev')).toEqual({ name: 'Bob', email: 'bob@example.com' })
    expect(authors.size).toBe(3)
  })

  it('strips control characters from author name and email', async () => {
    const stdout = 'refs/heads/evil\0Ev\u001b[2Jil\u0007\0<ev\u001b]0;PWNED\u0007il@example.com>\0'
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    const authors = await getBranchAuthors('/repo')
    expect(authors.get('evil')).toEqual({ name: 'Ev[2Jil', email: 'ev]0;PWNEDil@example.com' })
  })
})

describe('getGitPath', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns absolute path unchanged', async () => {
    const absolutePath = resolve('/', 'home', 'user', 'project', '.git', 'hooks')
    const cwd = resolve('/', 'some', 'cwd')
    vi.mocked(execa).mockResolvedValue({ stdout: absolutePath } as any)

    const result = await getGitPath('hooks', cwd)
    expect(result).toBe(absolutePath)
    expect(execa).toHaveBeenCalledWith('git', ['rev-parse', '--git-path', 'hooks'], { cwd })
  })

  it('resolves relative path against cwd', async () => {
    const relativePath = 'objects/pack'
    vi.mocked(execa).mockResolvedValue({ stdout: relativePath } as any)

    const cwd = 'C:\\home\\user\\project'
    const result = await getGitPath('objects/pack', cwd)
    expect(result).toBe(resolve(cwd, relativePath))
  })

  it('uses process.cwd() when cwd is omitted', async () => {
    const relativePath = 'objects/pack'
    vi.mocked(execa).mockResolvedValue({ stdout: relativePath } as any)

    const result = await getGitPath('objects/pack')
    expect(result).toBe(resolve(process.cwd(), relativePath))
  })
})

describe('getGitDirSize', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sizes the directory resolved from a relative --git-common-dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'git-broom-'))
    try {
      const commonDir = join(root, 'repo', '.git')
      const worktree = join(root, 'worktree')
      mkdirSync(join(commonDir, 'objects'), { recursive: true })
      mkdirSync(worktree)
      writeFileSync(join(commonDir, 'HEAD'), '0123456789')
      writeFileSync(join(commonDir, 'objects', 'pack'), '12345')
      vi.mocked(execa).mockResolvedValue({ stdout: '../repo/.git' } as any)

      const size = await getGitDirSize(worktree)

      expect(size).toBe(15)
      expect(execa).toHaveBeenCalledWith('git', ['rev-parse', '--git-common-dir'], { cwd: worktree })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
// Mimics execa's `buffer: false` subprocess: lines stream out via iterable(), and awaiting it rejects on failure.
function mockFsckProcess(lines: string[], failure?: Error) {
  const subprocess = new Promise((resolve, reject) => {
    setImmediate(() => (failure ? reject(failure) : resolve({})))
  })
  return Object.assign(subprocess, {
    iterable: async function* () {
      yield* lines
    },
  })
}

describe('getDanglingObjects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('streams fsck output without buffering and keeps known object types', async () => {
    const lines = ['unreachable blob aaa', 'unreachable tag bbb', 'unreachable bogus ccc', 'unreachable commit ddd']
    vi.mocked(execa).mockReturnValue(mockFsckProcess(lines) as any)

    const objects = await getDanglingObjects('/repo')
    expect(objects).toEqual([
      { type: 'blob', hash: 'aaa' },
      { type: 'tag', hash: 'bbb' },
      { type: 'commit', hash: 'ddd' },
    ])
    expect(execa).toHaveBeenCalledWith('git', ['fsck', '--unreachable', '--no-reflogs'], expect.objectContaining({ buffer: false }))
  })

  it('handles large fsck output without materializing every line up front', async () => {
    const count = 50_000
    const hashFor = (i: number) => i.toString(16).padStart(40, '0')
    const subprocess = new Promise((resolve) => setImmediate(() => resolve({})))
    vi.mocked(execa).mockReturnValue(
      Object.assign(subprocess, {
        iterable: async function* () {
          for (let i = 0; i < count; i++) yield `unreachable blob ${hashFor(i)}`
        },
      }) as any,
    )

    const objects = await getDanglingObjects('/repo')
    expect(objects).toHaveLength(count)
    expect(objects[count - 1]).toEqual({ type: 'blob', hash: hashFor(count - 1) })
  })

  it('rethrows fsck failures even when unreachable objects were printed', async () => {
    const error = new Error('fsck failed')
    vi.mocked(execa).mockReturnValue(mockFsckProcess(['unreachable blob aaa'], error) as any)

    await expect(getDanglingObjects('/repo')).rejects.toBe(error)
  })
})

describe('garbageCollect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(execa).mockResolvedValue({ stdout: '' } as any)
  })

  const lastGitArgs = () => vi.mocked(execa).mock.calls.at(-1)?.[1] as string[]

  it('passes --prune=now when pruneNow is requested', async () => {
    await garbageCollect(false, '/repo', { pruneNow: true })
    expect(lastGitArgs()).toEqual(expect.arrayContaining(['gc', '--prune=now']))
    expect(lastGitArgs()).not.toContain('--aggressive')
  })

  it('uses plain gc by default', async () => {
    await garbageCollect(false, '/repo')
    expect(lastGitArgs()).toEqual(['gc'])
  })
})

describe('deleteBranch', () => {
  function mockGit(options: { current?: string; worktrees?: string[]; configFails?: boolean } = {}) {
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key === 'symbolic-ref --quiet HEAD') return { stdout: `refs/heads/${options.current ?? 'main'}` }
      if (key === 'worktree list --porcelain') {
        return { stdout: options.worktrees?.map((b) => `worktree /w\nbranch refs/heads/${b}\n`).join('\n') ?? '' }
      }
      if (key.startsWith('config --remove-section') && options.configFails) throw new Error('no such section')
      return { stdout: '' }
    }) as any)
  }

  const gitCalls = () => vi.mocked(execa).mock.calls.map(([, args]) => (args as string[]).join(' '))

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects a branch checked out in a worktree without updating refs', async () => {
    mockGit({ worktrees: ['feature/x'] })

    await expect(deleteBranch('feature/x', 'abc123', '/repo')).rejects.toThrow('checked out')
    expect(gitCalls().some((call) => call.startsWith('update-ref'))).toBe(false)
  })

  it('rejects the currently checked-out branch', async () => {
    mockGit({ current: 'feature/y' })

    await expect(deleteBranch('feature/y', 'abc123', '/repo')).rejects.toThrow('checked out')
    expect(gitCalls().some((call) => call.startsWith('update-ref'))).toBe(false)
  })

  it('deletes with --no-deref and compare-and-delete against the expected SHA, then removes the branch config section', async () => {
    mockGit()

    await deleteBranch('feature/z', 'abc123', '/repo')

    expect(gitCalls()).toContain('update-ref --no-deref -d refs/heads/feature/z abc123')
    expect(gitCalls()).toContain('config --remove-section branch.feature/z')
  })

  it('rejects instead of deleting when the current-branch lookup fails', async () => {
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key.startsWith('symbolic-ref')) throw Object.assign(new Error('unknown option'), { exitCode: 129 })
      return { stdout: '' }
    }) as any)

    await expect(deleteBranch('feature/z', 'abc123', '/repo')).rejects.toThrow('unknown option')
    expect(gitCalls().some((call) => call.startsWith('update-ref'))).toBe(false)
  })

  it('still succeeds when the branch has no config section to remove', async () => {
    mockGit({ configFails: true })

    await expect(deleteBranch('feature/z', 'abc123', '/repo')).resolves.toBeUndefined()
  })
})

describe('getCurrentBranch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the branch name without the refs/heads/ prefix', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: 'refs/heads/feature/x' } as any)
    await expect(getCurrentBranch('/repo')).resolves.toBe('feature/x')
  })

  it('returns null for a detached HEAD', async () => {
    vi.mocked(execa).mockRejectedValue(Object.assign(new Error('not a symbolic ref'), { exitCode: 1 }))
    await expect(getCurrentBranch('/repo')).resolves.toBeNull()
  })

  it('throws when the lookup fails for any other reason', async () => {
    vi.mocked(execa).mockRejectedValue(Object.assign(new Error('fatal: not a git repository'), { exitCode: 128 }))
    await expect(getCurrentBranch('/repo')).rejects.toThrow('not a git repository')
  })
})
