import { describe, expect, it, vi, beforeEach } from 'vitest'
import { resolve } from 'path'

vi.mock('execa', () => ({
  execa: vi.fn(),
}))

import { execa } from 'execa'
import { getBranchAuthors, getDanglingObjects, getGitPath, getMergedBranches, getWorktreeBranches } from './git.js'

describe('getMergedBranches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('strips current (*) and worktree (+) markers from merged branch names', async () => {
    vi.mocked(execa).mockResolvedValue({ stdout: '* main\n+ feature/in-worktree\n  feature/merged' } as any)

    expect(await getMergedBranches('/repo')).toEqual(['main', 'feature/in-worktree', 'feature/merged'])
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
describe('getDanglingObjects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps known object types and drops unrecognized ones', async () => {
    const stdout = 'unreachable blob aaa\nunreachable tag bbb\nunreachable bogus ccc\nunreachable commit ddd'
    vi.mocked(execa).mockResolvedValue({ stdout } as any)

    const objects = await getDanglingObjects('/repo')
    expect(objects).toEqual([
      { type: 'blob', hash: 'aaa' },
      { type: 'tag', hash: 'bbb' },
      { type: 'commit', hash: 'ddd' },
    ])
  })

  it('keeps unreachable objects printed before fsck exits non-zero', async () => {
    const error = Object.assign(new Error('fsck failed'), { stdout: 'unreachable blob aaa\n' })
    vi.mocked(execa).mockRejectedValue(error)

    await expect(getDanglingObjects('/repo')).resolves.toEqual([{ type: 'blob', hash: 'aaa' }])
  })

  it('rethrows fsck failures without usable output instead of reporting zero objects', async () => {
    const error = Object.assign(new Error('git fsck: object corrupt'), { stdout: '' })
    vi.mocked(execa).mockRejectedValue(error)

    await expect(getDanglingObjects('/repo')).rejects.toBe(error)
  })
})
