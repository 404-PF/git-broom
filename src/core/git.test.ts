import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'

vi.mock('execa', () => ({
  execa: vi.fn(),
}))

import { execa } from 'execa'
import { makeTempDir } from '../test-utils/temp-dir.js'
import { clearSshProbeCache, deleteBranch, findMissingObjects, getCurrentBranch, garbageCollect, getBranchAuthors, getDanglingObjects, getGitDirSize, getGitPath, getLocalBranches, getMergedBranches, getUpstreamSyncedBranches, getWorktreeBranches, loadBranchState, pruneRemote } from './git.js'

// Mocks execa as git: strips the per-invocation `-c` prefix and answers `config` lookups for core.sshCommand and ssh.variant (unset by default).
// Non-git commands are SSH wrapper probes (`<wrapper> -G host`), which succeed only when probeSucceeds is set.
function gitMock(handler: (args: string[]) => unknown, configuredSshCommand: string | null = null, configuredVariant: string | null = null, probeSucceeds = false, remoteList = 'origin') {
  return async (cmd: string, rawArgs: string[]) => {
    if (cmd !== 'git') {
      if (probeSucceeds) return { stdout: '' }
      throw Object.assign(new Error('probe failed'), { exitCode: 255 })
    }
    const args = rawArgs[0] === '-c' ? rawArgs.slice(2) : rawArgs
    if (args[0] === 'config') {
      const value = args[2] === 'ssh.variant' ? configuredVariant : configuredSshCommand
      if (value === null) throw Object.assign(new Error('unset'), { exitCode: 1 })
      return { stdout: value }
    }
    if (args.length === 1 && args[0] === 'remote') return { stdout: remoteList }
    return handler(args)
  }
}

const SSH_ENV_KEYS = ['GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_SSH_VARIANT'] as const
type SshEnvKey = (typeof SSH_ENV_KEYS)[number]

// Clears SSH env vars, applies `env`, runs `fn`, then restores the original values (deleting keys that were unset).
async function withSshEnv<T>(env: Partial<Record<SshEnvKey, string>>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(SSH_ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of SSH_ENV_KEYS) delete process.env[key]
  Object.assign(process.env, env)
  try {
    return await fn()
  } finally {
    for (const key of SSH_ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

// Runs pruneRemote with SSH env vars set (unset unless given) and returns the git prune call's args and execa options.
async function pruneCallWith({ env = {}, configuredSshCommand = null, configuredVariant = null, probeSucceeds = false }: { env?: Partial<Record<SshEnvKey, string>>; configuredSshCommand?: string | null; configuredVariant?: string | null; probeSucceeds?: boolean } = {}) {
  return withSshEnv(env, async () => {
    vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), configuredSshCommand, configuredVariant, probeSucceeds) as any)
    await pruneRemote('origin', '/repo')
    const [, args, options] = vi.mocked(execa).mock.calls.find(([, callArgs]) => Array.isArray(callArgs) && callArgs.includes('prune')) as unknown as [string, string[], { env: Record<string, string> }]
    return { args, options }
  })
}

describe('network git calls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearSshProbeCache()
  })

  it('probes an unrecognized GIT_SSH wrapper only once across repeated network calls', async () => {
    await withSshEnv({ GIT_SSH: '/usr/local/bin/cached-ssh' }, async () => {
      vi.mocked(execa).mockImplementation(gitMock(() => ({ stdout: '' }), null, null, true) as any)
      await pruneRemote('origin', '/repo')
      await pruneRemote('origin', '/repo')

      const probes = vi.mocked(execa).mock.calls.filter(([cmd, args]) => cmd === '/usr/local/bin/cached-ssh' && Array.isArray(args) && args.join(' ') === '-G localhost')
      expect(probes).toHaveLength(1)
    })
  })

  it('bounds remote prune with a timeout and disables credential and SSH prompts', async () => {
    const { args, options } = await pruneCallWith()

    expect(args).toEqual(['-c', 'core.sshCommand=ssh -o BatchMode=yes', 'remote', 'prune', '--', 'origin'])
    expect(options).toMatchObject({
      cwd: '/repo',
      timeout: expect.any(Number),
      env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
    })
  })

  it('honors a configured core.sshCommand by inserting BatchMode after its program instead of overriding it', async () => {
    const { args, options } = await pruneCallWith({ configuredSshCommand: '/opt/custom-ssh --proxy', probeSucceeds: true })

    expect(args).toEqual(['-c', 'core.sshCommand=/opt/custom-ssh -o BatchMode=yes --proxy', 'remote', 'prune', '--', 'origin'])
    expect(options.env).not.toHaveProperty('GIT_SSH_COMMAND')
  })

  it('leaves a configured core.sshCommand wrapper that fails the -G probe unmodified, so positional arguments are not shifted', async () => {
    const { args } = await pruneCallWith({ configuredSshCommand: '/tmp/wrap.sh' })

    expect(args).toEqual(['-c', 'core.sshCommand=/tmp/wrap.sh', 'remote', 'prune', '--', 'origin'])
  })

  it('leaves a GIT_SSH_COMMAND wrapper that fails the -G probe unmodified', async () => {
    const { options } = await pruneCallWith({ env: { GIT_SSH_COMMAND: '/tmp/wrap.sh --proxy' } })

    expect(options.env.GIT_SSH_COMMAND).toBe('/tmp/wrap.sh --proxy')
  })

  it('places BatchMode before user options so a conflicting BatchMode=no cannot win', async () => {
    const { args } = await pruneCallWith({ configuredSshCommand: 'ssh -o BatchMode=no' })

    expect(args).toEqual(['-c', 'core.sshCommand=ssh -o BatchMode=yes -o BatchMode=no', 'remote', 'prune', '--', 'origin'])
  })

  it.each([
    ['uses -batch instead of -o BatchMode=yes for PuTTY-family configured commands', { configuredSshCommand: '"C:\\Program Files\\PuTTY\\plink.exe" -v' }, 'core.sshCommand="C:\\Program Files\\PuTTY\\plink.exe" -v -batch'],
    ['recognizes single-quoted PuTTY-family executables', { configuredSshCommand: "'/usr/bin/plink' -v" }, "core.sshCommand='/usr/bin/plink' -v -batch"],
    ['lets an explicit ssh.variant=plink override the basename of a wrapper', { configuredSshCommand: '/opt/company-ssh', configuredVariant: 'plink' }, 'core.sshCommand=/opt/company-ssh -batch'],
  ])('%s', async (_label, config, expectedSshCommand) => {
    const { args } = await pruneCallWith(config)

    expect(args).toEqual(['-c', expectedSshCommand, 'remote', 'prune', '--', 'origin'])
  })

  it.each([
    ['leaves an unrecognized wrapper unmodified, matching Git’s simple variant', '/usr/local/bin/proxy-ssh', false, '/usr/local/bin/proxy-ssh'],
    ['adds BatchMode to a wrapper named ssh', '/usr/bin/ssh', false, '/usr/bin/ssh -o BatchMode=yes'],
    ['shell-quotes a path with spaces and backslashes so it stays one program', 'C:\\Program Files\\PuTTY\\plink.exe', false, "'C:\\Program Files\\PuTTY\\plink.exe' -batch"],
    ['keeps an apostrophe in an OpenSSH path intact', "/opt/o'brien/ssh", false, "'/opt/o'\\''brien/ssh' -o BatchMode=yes"],
    ['keeps an apostrophe in a PuTTY-family path intact', "/opt/o'brien/plink", false, "'/opt/o'\\''brien/plink' -batch"],
    ['quotes a first word containing "=" so the shell does not read it as an assignment', 'x=y/ssh', false, "'x=y/ssh' -o BatchMode=yes"],
    ['adds OpenSSH options to an unrecognized wrapper that answers the -G probe', '/usr/local/bin/proxy-ssh', true, '/usr/local/bin/proxy-ssh -o BatchMode=yes'],
  ])('GIT_SSH: %s', async (_label, gitSsh, probeSucceeds, expectedSshCommand) => {
    const { args, options } = await pruneCallWith({ env: { GIT_SSH: gitSsh }, probeSucceeds })

    expect(args).toEqual(['-c', `core.sshCommand=${expectedSshCommand}`, 'remote', 'prune', '--', 'origin'])
    expect(options.env).not.toHaveProperty('GIT_SSH_COMMAND')
  })

  it('runs the -G probe against an unrecognized GIT_SSH wrapper directly, without a shell, in the repository cwd', async () => {
    await pruneCallWith({ env: { GIT_SSH: 'C:\\Tools\\My Wrapper\\proxy-ssh.exe' }, probeSucceeds: true })

    expect(vi.mocked(execa)).toHaveBeenCalledWith('C:\\Tools\\My Wrapper\\proxy-ssh.exe', ['-G', 'localhost'], expect.objectContaining({ cwd: '/repo' }))
    expect(vi.mocked(execa)).not.toHaveBeenCalledWith(expect.stringContaining('-G localhost'), expect.anything(), expect.objectContaining({ shell: true }))
  })

  it('probes a configured wrapper with its arguments so an argument-requiring wrapper is recognized', async () => {
    const { args } = await pruneCallWith({ configuredSshCommand: '/usr/local/bin/proxy-ssh --proxy', probeSucceeds: true })

    expect(vi.mocked(execa)).toHaveBeenCalledWith('/usr/local/bin/proxy-ssh --proxy -G localhost', expect.objectContaining({ shell: true, cwd: '/repo' }))
    expect(args).toEqual(['-c', 'core.sshCommand=/usr/local/bin/proxy-ssh -o BatchMode=yes --proxy', 'remote', 'prune', '--', 'origin'])
  })

  it('lets GIT_SSH_VARIANT override the basename of GIT_SSH_COMMAND', async () => {
    const { args, options } = await pruneCallWith({ env: { GIT_SSH_COMMAND: '/usr/local/bin/plink', GIT_SSH_VARIANT: 'ssh' } })

    expect(args).toEqual(['remote', 'prune', '--', 'origin'])
    expect(options.env.GIT_SSH_COMMAND).toBe('/usr/local/bin/plink -o BatchMode=yes')
  })

  it('applies the variant-aware flag to GIT_SSH_COMMAND from the environment', async () => {
    const { args, options } = await pruneCallWith({ env: { GIT_SSH_COMMAND: '/usr/local/bin/tortoiseplink' } })

    expect(args).toEqual(['remote', 'prune', '--', 'origin'])
    expect(options.env.GIT_SSH_COMMAND).toBe('/usr/local/bin/tortoiseplink -batch')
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

  // Remote 'origin' has 'pushed' (tip ppp, ancestor of local aaa) and 'force-pushed' (rewritten, not an ancestor).
  function mockPushedRemote() {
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
  }

  function executedGitCommands() {
    return vi.mocked(execa).mock.calls.map((c) => (c[1] as string[]).join(' '))
  }

  it('counts only branches whose tip is an ancestor of the live remote tip, and skips local upstreams', async () => {
    mockPushedRemote()

    const { synced } = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual(['pushed'])
    expect(executedGitCommands().some((c) => c.includes('ls-remote --heads .'))).toBe(false)
  })

  it('uses provided knownRemotes instead of querying git remote', async () => {
    mockPushedRemote()

    const { synced } = await getUpstreamSyncedBranches('/repo', { knownRemotes: ['origin'] })

    expect([...synced]).toEqual(['pushed'])
    expect(executedGitCommands().some((c) => c.startsWith('remote'))).toBe(false)
  })

  it('treats remotes missing from knownRemotes as untrusted', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const { synced } = await getUpstreamSyncedBranches('/repo', { knownRemotes: [] })

    expect([...synced]).toEqual([])
    expect(executedGitCommands().some((c) => c.startsWith('ls-remote'))).toBe(false)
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
          '--',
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

    const { synced } = await getUpstreamSyncedBranches('/repo')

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

    const { synced } = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual(['pushed'])
    expect(fetchCalls).toEqual([
      [
        'fetch',
        '--no-tags',
        '--quiet',
        '--refmap=',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        '--',
        'origin',
        'refs/heads/pushed',
        'refs/heads/force-pushed',
      ],
    ])
  })

  it('never passes a remote name that is not configured or starts with a dash to git', async () => {
    const hostile = '--upload-pack=touch /tmp/x #'
    const unconfigured = 'ghost-remote'
    const hostileForEachRef = [
      `refs/heads/feat\0aaa\0${hostile}\0refs/heads/feat\0`,
      `refs/heads/ghost\0bbb\0${unconfigured}\0refs/heads/ghost\0`,
    ].join('\n')
    const seen: string[][] = []
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      seen.push(args)
      if (args[0] === 'for-each-ref') return { stdout: hostileForEachRef }
      throw new Error(`unexpected git ${args.join(' ')}`)
    }, null, null, false, `origin\n${hostile}`) as any)

    const { synced } = await getUpstreamSyncedBranches('/repo')

    expect(seen.length).toBeGreaterThan(0)
    expect([...synced]).toEqual([])
    expect(seen.some((args) => args[0] === 'ls-remote' || args[0] === 'fetch')).toBe(false)
    expect(seen.some((args) => args.includes(unconfigured))).toBe(false)
  })

  it('fails closed when the remote tip cannot be fetched', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef }
      if (args[0] === 'ls-remote') return { stdout: 'ppp\trefs/heads/pushed' }
      if (args[0] === 'cat-file') throw new Error('missing object')
      if (args[0] === 'fetch') throw new Error('network down')
      throw new Error(`unexpected git ${args.join(' ')}`)
    }) as any)

    const { synced } = await getUpstreamSyncedBranches('/repo')

    expect([...synced]).toEqual([])
  })

  it('never contacts the remote when allowFetch is false, using local tracking refs as tips', async () => {
    const trackedRef = 'refs/heads/pushed\0aaa\0origin\0refs/heads/pushed\0\0refs/remotes/origin/pushed\n'
      + 'refs/heads/force-pushed\0bbb\0origin\0refs/heads/force-pushed\0\0refs/remotes/origin/force-pushed';
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref' && args.at(-1) === 'refs/') return { stdout: 'refs/remotes/origin/pushed\0ppp' };
      if (args[0] === 'for-each-ref') return { stdout: trackedRef };
      if (args[0] === 'cat-file') return { stdout: '' };
      if (args[0] === 'merge-base') return { stdout: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    }) as any);

    const { synced, unverified } = await getUpstreamSyncedBranches('/repo', { allowFetch: false });

    expect([...synced]).toEqual(['pushed']);
    expect([...unverified]).toEqual(['force-pushed']);
    const calls = vi.mocked(execa).mock.calls.map((c) => (c[1] as string[]).join(' '));
    expect(calls.some((c) => c.startsWith('ls-remote') || c.startsWith('fetch'))).toBe(false);
  });

  it('reads tracking tips outside refs/remotes/ when a custom fetch refspec is used', async () => {
    const trackedRef = 'refs/heads/pushed\0aaa\0origin\0refs/heads/pushed\0\0refs/custom/origin/pushed';
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref' && args.at(-1) === 'refs/') return { stdout: 'refs/custom/origin/pushed\0aaa' };
      if (args[0] === 'for-each-ref') return { stdout: trackedRef };
      if (args[0] === 'cat-file') return { stdout: '' };
      if (args[0] === 'merge-base') return { stdout: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    }) as any);

    const { synced, unverified } = await getUpstreamSyncedBranches('/repo', { allowFetch: false });

    expect([...synced]).toEqual(['pushed']);
    expect([...unverified]).toEqual([]);
  });

  it('treats a branch with no local tracking ref as unverified when not fetching', async () => {
    vi.mocked(execa).mockImplementation(gitMock((args) => {
      if (args[0] === 'for-each-ref') return { stdout: forEachRef };
      if (args[0] === 'ls-remote') throw new Error('must not contact remote');
      throw new Error(`unexpected git ${args.join(' ')}`);
    }) as any);

    const { synced, unverified } = await getUpstreamSyncedBranches('/repo', { allowFetch: false });

    expect([...synced]).toEqual([]);
    expect([...unverified]).toEqual(['pushed', 'force-pushed']);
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
      if (args[0] === 'rev-parse') return { stdout: 'abc123' }
      if (args.includes('--merged=HEAD')) return { stdout: 'main\nold-merged' }
      if (args[0] === 'for-each-ref') {
        return {
          stdout: [
            'refs/heads/main\x002020-01-01 00:00:00 +0000\x00aaaaaaa\x00' + 'a'.repeat(40) + '\x00old work',
            'refs/heads/fresh\x002099-01-01 00:00:00 +0000\x00bbbbbbb\x00' + 'b'.repeat(40) + '\x00new work',
          ].join('\n'),
        }
      }
      return { stdout: '' }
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

  it('returns merged branch names from for-each-ref output', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: 'main\nfeature/in-worktree\nfeature/merged' } as any)

    expect(await getMergedBranches('/repo')).toEqual(['main', 'feature/in-worktree', 'feature/merged'])
  })

  it('queries the local branch namespace with --merged=HEAD and strips the ref prefix', async () => {
    vi.mocked(execa).mockImplementation((async (_cmd: string, args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: 'abc123' }
      return { stdout: 'refs/heads/main\nrefs/heads/feat-done' }
    }) as any)

    expect(await getMergedBranches('/repo')).toEqual(['main', 'feat-done'])
    const forEachRef = vi.mocked(execa).mock.calls.find((c) => (c[1] as string[])[0] === 'for-each-ref')!
    expect(forEachRef[1]).toEqual(['for-each-ref', '--merged=HEAD', '--format=%(refname)', 'refs/heads/'])
  })

  it('is not affected by color.ui=always, which colors `git branch` output', async () => {
    const colored = '\u001b[32m  feat-done\u001b[m\n\u001b[32m  main\u001b[m'
    vi.mocked(execa).mockImplementation((async (_cmd: string, args: string[]) => {
      if (args[0] === 'rev-parse') return { stdout: 'abc123' }
      if (args[0] === 'branch') return { stdout: colored }
      return { stdout: 'main\nfeat-done' }
    }) as any)

    expect(await getMergedBranches('/repo')).toEqual(['main', 'feat-done'])
    expect(vi.mocked(execa).mock.calls.some((c) => (c[1] as string[])[0] === 'branch')).toBe(false)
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
    const root = makeTempDir('dir-size')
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
      expect(execa).toHaveBeenCalledWith('git', ['rev-parse', '--git-common-dir'], { cwd: worktree, stripFinalNewline: false })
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

describe('findMissingObjects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('forwards hashes as stdin and collects only missing objects', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: 'aaa missing\nbbb blob 12\nccc missing' } as any)

    const missing = await findMissingObjects(['aaa', 'bbb', 'ccc'], '/repo')

    expect(missing).toEqual(new Set(['aaa', 'ccc']))
    expect(execa).toHaveBeenCalledWith('git', ['cat-file', '--batch-check'], expect.objectContaining({ cwd: '/repo', input: 'aaa\nbbb\nccc\n' }))
  })

  it('skips the git call when there are no hashes', async () => {
    expect(await findMissingObjects([], '/repo')).toEqual(new Set())
    expect(execa).not.toHaveBeenCalled()
  })

  it('splits hashes into chunks and unions the missing sets', async () => {
    vi.mocked(execa).mockImplementation((async (_cmd: string, _args: string[], options: { input: string }) => {
      const hashes = options.input.trimEnd().split('\n')
      const stdout = hashes.map((h) => (h === 'bbb' || h === 'eee' ? `${h} missing` : `${h} blob 1`)).join('\n')
      return { stdout }
    }) as any)

    const missing = await findMissingObjects(['aaa', 'bbb', 'ccc', 'ddd', 'eee'], '/repo', 2)

    expect(missing).toEqual(new Set(['bbb', 'eee']))
    expect(execa).toHaveBeenCalledTimes(3)
    expect(execa).toHaveBeenNthCalledWith(2, 'git', ['cat-file', '--batch-check'], expect.objectContaining({ input: 'ccc\nddd\n' }))
  })

  it('rejects non-positive or non-integer chunk sizes instead of looping forever', async () => {
    for (const chunkSize of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(findMissingObjects(['aaa'], '/repo', chunkSize)).rejects.toThrow('chunkSize must be a positive integer')
    }
    expect(execa).not.toHaveBeenCalled()
  })
})

describe('garbageCollect', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(execa).mockResolvedValue({ stdout: '' } as any)
  })

  const lastGitArgs = () => vi.mocked(execa).mock.calls.at(-1)?.[1] as string[]

  it('uses plain gc by default', async () => {
    await garbageCollect(false, '/repo')
    expect(lastGitArgs()).toEqual(['gc'])
  })

  it('keeps the gc.pruneExpire grace period when aggressive', async () => {
    await garbageCollect(true, '/repo')
    expect(lastGitArgs()).toEqual(['gc', '--aggressive'])
  })
})

describe('deleteBranch', () => {
  function mockGit(options: { current?: string; worktrees?: string[]; configFails?: boolean; recreatedSha?: string } = {}) {
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key === 'symbolic-ref --quiet HEAD') return { stdout: `refs/heads/${options.current ?? 'main'}` }
      if (key === 'worktree list --porcelain') {
        return { stdout: options.worktrees?.map((b) => `worktree /w\nbranch refs/heads/${b}\n`).join('\n') ?? '' }
      }
      if (key.startsWith('config --remove-section') && options.configFails) throw new Error('no such section')
      if (key.startsWith('rev-parse --verify --quiet')) {
        if (options.recreatedSha) return { stdout: options.recreatedSha }
        throw Object.assign(new Error('missing'), { exitCode: 1 })
      }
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

  it('leaves an unborn branch checked out during deletion untouched and reports the recovery command', async () => {
    let head = 'main'
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key === 'symbolic-ref --quiet HEAD') return { stdout: `refs/heads/${head}` }
      if (key === 'worktree list --porcelain') return { stdout: '' }
      if (key === 'rev-parse --verify --quiet refs/heads/feature/race') throw Object.assign(new Error('missing'), { exitCode: 1 })
      if (key.startsWith('update-ref --no-deref -d')) head = 'feature/race'
      return { stdout: '' }
    }) as any)

    await expect(deleteBranch('feature/race', 'abc123', '/repo')).rejects.toThrow(
      `git update-ref --no-deref refs/heads/feature/race abc123 ${'0'.repeat(6)}`,
    )
    expect(gitCalls()).toContain('update-ref --no-deref -d refs/heads/feature/race abc123')
    expect(gitCalls().some((call) => call.startsWith('update-ref --no-deref refs/heads/'))).toBe(false)
    expect(gitCalls().some((call) => call.startsWith('config --remove-section'))).toBe(false)
  })

  it('uses a SHA-256-length zero OID in the recovery command for a SHA-256 branch', async () => {
    const sha256 = 'a'.repeat(64)
    let head = 'main'
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key === 'symbolic-ref --quiet HEAD') return { stdout: `refs/heads/${head}` }
      if (key === 'worktree list --porcelain') return { stdout: '' }
      if (key === 'rev-parse --verify --quiet refs/heads/feature/race') throw Object.assign(new Error('missing'), { exitCode: 1 })
      if (key.startsWith('update-ref --no-deref -d')) head = 'feature/race'
      return { stdout: '' }
    }) as any)

    await expect(deleteBranch('feature/race', sha256, '/repo')).rejects.toThrow(`${'0'.repeat(64)}`)
  })

  it('does not overwrite a branch recreated at another SHA and reports how to recover the old tip', async () => {
    let head = 'main'
    vi.mocked(execa).mockImplementation((async (_file: string, args: string[]) => {
      const key = args.join(' ')
      if (key === 'symbolic-ref --quiet HEAD') return { stdout: `refs/heads/${head}` }
      if (key === 'worktree list --porcelain') return { stdout: '' }
      if (key === 'rev-parse --verify --quiet refs/heads/feature/race') return { stdout: 'def456' }
      if (key.startsWith('update-ref --no-deref -d')) head = 'feature/race'
      return { stdout: '' }
    }) as any)

    await expect(deleteBranch('feature/race', 'abc123', '/repo')).rejects.toThrow(
      'git update-ref --no-deref refs/heads/feature/race abc123 def456',
    )
    expect(gitCalls()).toContain('update-ref --no-deref -d refs/heads/feature/race abc123')
    expect(gitCalls().some((call) => call.startsWith('update-ref --no-deref refs/heads/'))).toBe(false)
  })

  it('does not claim the old tip is unreferenced when the branch is recreated at the same SHA', async () => {
    mockGit({ recreatedSha: 'abc123' })

    const error = await deleteBranch('feature/z', 'abc123', '/repo').catch((err: Error) => err)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('recreated at the same tip abc123')
    expect((error as Error).message).not.toContain('no longer referenced')
    expect(gitCalls().some((call) => call.startsWith('config --remove-section'))).toBe(false)
  })

  it('keeps the config section when the branch is recreated without checkout during deletion', async () => {
    mockGit({ recreatedSha: 'def456' })

    await expect(deleteBranch('feature/z', 'abc123', '/repo')).rejects.toThrow(
      'git update-ref --no-deref refs/heads/feature/z abc123 def456',
    )
    expect(gitCalls().some((call) => call.startsWith('config --remove-section'))).toBe(false)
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
