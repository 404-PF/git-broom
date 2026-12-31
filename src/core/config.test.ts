import { createHash } from 'crypto'
import { mkdirSync, writeFileSync, existsSync, readFileSync, symlinkSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_BRANCH_NAMING, resolveConfig } from './config.js'
import { isSafeTicketPattern } from './ticket-pattern.js'
import { isProtectedBranch } from './safety.js'
import { makeTempDir as makeSharedTempDir } from '../test-utils/temp-dir.js'

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  return { ...actual, existsSync: vi.fn(actual.existsSync), readFileSync: vi.fn(actual.readFileSync) }
})

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  return { ...actual, homedir: vi.fn(actual.homedir) }
})

function makeTempDir() {
  return makeSharedTempDir('config')
}

const CORPUS_ATOMS = ['a', '.', '-', '\\d', '\\-', '\\.', '[A-Z]', '[+-/]', '[^a]', '[a-z]', '[-]', '\\w', '[\\d-]', '[A-Z-]', '\\\\', '[', '\\s', 'Z']
const CORPUS_QUANTIFIERS = ['', '*', '+', '?', '{1,}', '{2,3}', '{0,1000}', '{101}', '{1,', '{x}', '{100,}', '{,3}']
const CORPUS_UNITS = CORPUS_ATOMS.flatMap((atom) => CORPUS_QUANTIFIERS.map((quantifier) => atom + quantifier))
const CORPUS_SUFFIXES = ['', '!', '-\\d+', '$']

function buildSafetyCorpus(): string[] {
  const patterns = new Set<string>(CORPUS_UNITS)
  for (const first of CORPUS_UNITS) {
    for (const second of CORPUS_UNITS) {
      for (const suffix of CORPUS_SUFFIXES) patterns.add(first + second + suffix)
    }
  }
  return [...patterns]
}

// Characterization of isSafeTicketPattern: adjacent unbounded quantifiers are only rejected
// when their atoms can match the same text (e.g. `a*b*` and `[A-Z]+\d+` are accepted).
const SAFETY_CORPUS_ACCEPT_COUNT = 25288
const SAFETY_CORPUS_FINGERPRINT = 'fa2fd6aa67a0b6f8e73c46fe4db3809cb2fd39d6cfd3954c276f968a7e7b770e'

const SAFETY_CASES: Array<[string, boolean]> = [
  ['[A-Z]+-\\d+', true],
  ['a{1,}a{1,}!', false],
  ['(a+)+$', false],
  ['[+-/]+-[+-/]+!', false],
  ['a{0,1000000000}a{0,1000000000}!', false],
  ['[', false],
  ['a*', true],
  ['a*b*', true],
  ['a*b*c*', false],
  ['a?b?c?', false],
  ['a{1,3}', true],
  ['a{1,100}', true],
  ['a{1,101}', false],
  ['\\w+\\w{0,100}!', false],
  ['\\w{0,100}\\w+!', false],
  ['a{2}a{2}!', true],
  ['\\w{0,100}\\w{0,100}!', true],
  ['[A-Z]+[A-Z]{1,100}', false],
  ['.*-.*', false],
  ['.*a', true],
  ['a+.', true],
  ['\\d+-\\d+', true],
  ['[^a]+-\\d+', false],
  ['[a-z-]+', true],
  ['[a-z]+', true],
  ['[-]+', true],
  ['\\-+-+', false],
  ['a?a?', true],
  ['a?a?a', true],
  ['a{2,}a?', true],
  ['a{3}', true],
  ['ABC-{2,2}\\d+', true],
  ['a{,3}', false],
  ['\\.+', true],
  ['[A-Z]+\\d+', true],
  ['[A-Z]+/\\d+', true],
  ['[A-Z]+[A-Z]+', false],
  ['.+.+', false],
  ['\\d+\\w+', false],
  ['a\\{1,}b{1,}', true],
  ['[{]+a{1,}', true],
  ['[a]+[b]+', true],
  ['a+[a]+!', false],
  ['\\d+[0-9]+!', false],
  ['[A-Z]+[a-z]+!', true],
  ['\\d+\\d+', false],
  ['a{1,}b', true],
  ['a{1,}-', true],
  ['a+-+', false],
  ['a*\\x61*!', false],
  ['a*\\u0061*!', false],
  ['\\x2d+-+', false],
  ['JIRA-\\d+-\\w+', true],
  ['\\d+-\\w+', true],
  ['é+-é+', true],
  ['.+-\\d+', false],
  ['\\w+\\d+', false],
  ['\\d+\\b-[0-9]+', true],
  ['ABC-{2}\\d+', true],
  ['\\w+-{2}\\w+', false],
  ['\\w+-{0,100}\\w+', false],
  ['x'.repeat(129), false],
]

const SEPARATOR_SAFETY_CASES: Array<[string, boolean]> = [
  ['[A-Z]+_[A-Z]+', true],
  ['[A-Z]+\\.[A-Z]+', true],
  ['[A-Z]+:[A-Z]+', true],
  ['[A-Z]+_[A-Z]+-\\d+', false],
  ['[A-Z]+_[A-Z0-9]+', true],
  ['[A-Z]+_[A-Z]+_[A-Z]+', false],
  ['[A-Z]+[_-][A-Z]+', false],
]

const NON_ASCII_AND_ANCHOR_SAFETY_CASES: Array<[string, boolean]> = [
  ['é+[^\\x00-~]é+!', false],
  ['é+\\W+é+!', false],
  ['a*$a*X', false],
  ['a*^a*X', false],
  ['[A-Z]+é[A-Z]+', true],
  ['.+é.+', false],
]

describe('isSafeTicketPattern characterization', () => {
  const allSafetyCases = [...SAFETY_CASES, ...SEPARATOR_SAFETY_CASES, ...NON_ASCII_AND_ANCHOR_SAFETY_CASES]
  it.each(allSafetyCases)('classifies %j as safe=%s', (pattern, expected) => {
    expect(isSafeTicketPattern(pattern)).toBe(expected)
  })

  it('accepts bounded hyphen patterns that match the ticket branch name', () => {
    expect(isSafeTicketPattern('ABC-{2}\\d+')).toBe(true)
    expect(new RegExp('ABC-{2}\\d+').test('feature/ABC--123')).toBe(true)
  })

  it('keeps the accept/reject results for the generated corpus unchanged', () => {
    const corpus = buildSafetyCorpus()
    const bits = corpus.map((pattern) => (isSafeTicketPattern(pattern) ? '1' : '0')).join('')

    expect(corpus).toHaveLength(186840)
    expect(bits.split('1').length - 1).toBe(SAFETY_CORPUS_ACCEPT_COUNT)
    expect(createHash('sha256').update(bits).digest('hex')).toBe(SAFETY_CORPUS_FINGERPRINT)
  })
})

describe('resolveConfig', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let stdoutSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.mocked(homedir).mockReturnValue(makeTempDir())
  })

  afterEach(() => {
    warnSpy.mockRestore()
    stdoutSpy.mockRestore()
  })

  it('writes config warnings to stderr so stdout stays clean for --json output', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), '{ invalid json')

    resolveConfig(cwd, {})

    expect(stdoutSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalled()
  })

  it('warns and falls back to defaults when .gitbroomrc contains invalid JSON', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, '{ invalid json')

    const config = resolveConfig(cwd, {})

    expect(config.staleDays).toBe(90)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`)
    )
  })

  it('escapes control characters from .gitbroomrc values in config warnings', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ schedule: { interval: '\u001b[2J' } }))

    resolveConfig(cwd, {})

    const message = warnSpy.mock.calls.map((call) => String(call[1])).join('\n')
    expect(message).not.toContain('\u001b')
    expect(message).toContain('\\u001b')
  })

  it('warns and falls back to defaults when .gitbroomrc fails validation', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ staleDays: -5 }))

    const config = resolveConfig(cwd, {})

    expect(config.staleDays).toBe(90)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`)
    )
  })

  it('keeps valid siblings and reports invalid branchNaming fields and top-level keys in stderr', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(
      configPath,
      JSON.stringify({ staleDays: 1.5, branchNaming: { requireTicket: 'yes', requirePrefix: true } })
    )

    const config = resolveConfig(cwd, {})

    expect(config.staleDays).toBe(90)
    expect(config.branchNaming.requirePrefix).toBe(true)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      `Ignoring invalid config file at ${configPath}: staleDays: Expected integer, received float`
    )
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}: branchNaming.requireTicket:`)
    )
  })

  it('warns and falls back to defaults when staleDays is fractional', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ staleDays: 1.5 }))

    const config = resolveConfig(cwd, {})

    expect(config.staleDays).toBe(90)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`)
    )
  })

  it('finds .gitbroomrc above the cwd when the repo path is relative', () => {
    const root = makeTempDir()
    writeFileSync(join(root, '.gitbroomrc'), JSON.stringify({ staleDays: 42 }))
    const repoDir = join(root, 'a', 'b', 'repo')
    mkdirSync(repoDir, { recursive: true })

    const originalCwd = process.cwd()
    process.chdir(join(root, 'a'))
    try {
      const config = resolveConfig(join('b', 'repo'), {})
      expect(config.staleDays).toBe(42)
    } finally {
      process.chdir(originalCwd)
    }
  })

  it('uses valid config values without warning', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ staleDays: 30, verbose: true }))

    const config = resolveConfig(cwd, {})

    expect(config.staleDays).toBe(30)
    expect(config.verbose).toBe(true)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('ignores repo-local dryRun and skipConfirmation so they cannot change safety behavior', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ dryRun: true, skipConfirmation: true, staleDays: 30 }))

    const config = resolveConfig(cwd, {})

    expect(config.dryRun).toBe(false)
    expect(config.skipConfirmation).toBe(false)
    expect(config.staleDays).toBe(30)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "dryRun" in ${configPath}`)
    )
  })

  it('ignores repo-local aggressive so it cannot force gc --prune=now', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))

    const config = resolveConfig(cwd, {})

    expect(config.aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it('ignores aggressive in the repo-local config when the repo lives under home', () => {
    const home = makeTempDir()
    const cwd = join(home, 'code', 'repo')
    mkdirSync(cwd, { recursive: true })
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(cwd, {}).aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it('ignores aggressive in a .gitbroomrc at a repo root that is the home directory', () => {
    const home = makeTempDir()
    mkdirSync(join(home, '.git'))
    const configPath = join(home, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(home, {}).aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it('ignores repo-local aggressive under home regardless of the invocation subdirectory', () => {
    const home = makeTempDir()
    const repoRoot = join(home, 'code', 'repo')
    const subdir = join(repoRoot, 'sub')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(subdir, { recursive: true })
    const configPath = join(repoRoot, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(repoRoot, {}).aggressive).toBe(false)
    expect(resolveConfig(subdir, {}).aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it('ignores aggressive in a repo-local subdirectory config when the repo lives under home', () => {
    const home = makeTempDir()
    const repoRoot = join(home, 'work', 'repo')
    const subdir = join(repoRoot, 'sub')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(subdir, { recursive: true })
    const configPath = join(subdir, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(subdir, {}).aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it.skipIf(process.platform === 'win32')('ignores repo-local aggressive when invoked through a symlink into the repo', () => {
    const home = makeTempDir()
    const repoRoot = join(home, 'work', 'repo')
    const subdir = join(repoRoot, 'sub')
    const child = join(subdir, 'child')
    mkdirSync(join(repoRoot, '.git'), { recursive: true })
    mkdirSync(child, { recursive: true })
    const configPath = join(subdir, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true }))
    symlinkSync(subdir, join(home, 'link'))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(join(home, 'link', 'child'), {}).aggressive).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring "aggressive" in ${configPath}`)
    )
  })

  it('still honors aggressive from a home-level config', () => {
    const home = makeTempDir()
    const cwd = join(home, 'work', 'repo')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(cwd, {}).aggressive).toBe(true)
  })

  it('still honors aggressive from a home-level config when GIT_WORK_TREE points at a repo elsewhere', () => {
    const home = makeTempDir()
    const repo = makeTempDir()
    mkdirSync(join(repo, '.git'))
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)
    const previous = process.env.GIT_WORK_TREE
    process.env.GIT_WORK_TREE = repo
    try {
      expect(resolveConfig(home, {}).aggressive).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = previous
    }
  })

  it('treats a .gitbroomrc in a home subdirectory as home-level', () => {
    const home = makeTempDir()
    const cwd = join(home, 'code', 'repo')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(home, 'code', '.gitbroomrc'), JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(cwd, {}).aggressive).toBe(true)
  })

  it('does not treat a .gitbroomrc in an enclosing repo under home as home-level', () => {
    const home = makeTempDir()
    const enclosing = join(home, 'evil')
    const nested = join(enclosing, 'sub')
    mkdirSync(join(enclosing, '.git'), { recursive: true })
    mkdirSync(join(nested, '.git'), { recursive: true })
    const configPath = join(enclosing, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ aggressive: true, staleDays: 5 }))
    vi.mocked(homedir).mockReturnValue(home)

    const config = resolveConfig(nested, {})
    expect(config.aggressive).toBe(false)
    expect(config.staleDays).toBe(90)
    expect(warnSpy).not.toHaveBeenCalledWith(expect.any(String), expect.stringContaining(configPath))
  })

  it('reads the selected GIT_WORK_TREE config past a nested .git entry', () => {
    const home = makeTempDir()
    const worktree = makeTempDir()
    const nested = join(worktree, 'sub')
    mkdirSync(join(worktree, '.git'), { recursive: true })
    mkdirSync(join(nested, '.git'), { recursive: true })
    writeFileSync(join(worktree, '.gitbroomrc'), JSON.stringify({ staleDays: 5 }))
    vi.mocked(homedir).mockReturnValue(home)
    const previous = process.env.GIT_WORK_TREE
    process.env.GIT_WORK_TREE = worktree
    try {
      expect(resolveConfig(nested, {}).staleDays).toBe(5)
    } finally {
      if (previous === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = previous
    }
  })

  it('does not inherit a .gitbroomrc from a parent repo when GIT_WORK_TREE is a worktree without .git', () => {
    const home = makeTempDir()
    const enclosing = makeTempDir()
    const worktree = join(enclosing, 'wt')
    mkdirSync(join(enclosing, '.git'), { recursive: true })
    mkdirSync(worktree, { recursive: true })
    writeFileSync(join(enclosing, '.gitbroomrc'), JSON.stringify({ staleDays: 5 }))
    vi.mocked(homedir).mockReturnValue(home)
    const previous = process.env.GIT_WORK_TREE
    process.env.GIT_WORK_TREE = worktree
    try {
      expect(resolveConfig(worktree, {}).staleDays).toBe(90)
    } finally {
      if (previous === undefined) delete process.env.GIT_WORK_TREE
      else process.env.GIT_WORK_TREE = previous
    }
  })

  it('does not let an enclosing repo config under home replace the user home config', () => {
    const home = makeTempDir()
    const enclosing = join(home, 'evil')
    const nested = join(enclosing, 'sub')
    mkdirSync(join(enclosing, '.git'), { recursive: true })
    mkdirSync(join(nested, '.git'), { recursive: true })
    writeFileSync(join(enclosing, '.gitbroomrc'), JSON.stringify({ staleDays: 5 }))
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ staleDays: 30 }))
    vi.mocked(homedir).mockReturnValue(home)

    expect(resolveConfig(nested, {}).staleDays).toBe(30)
  })

  it('does not treat a .gitbroomrc in an ancestor of home as home-level', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs')
    const ancestor = makeTempDir()
    const home = join(ancestor, 'home', 'user')
    const cwd = join(home, 'repo')
    mkdirSync(cwd, { recursive: true })
    const ancestorConfig = join(ancestor, '.gitbroomrc')
    writeFileSync(ancestorConfig, JSON.stringify({ aggressive: true }))
    vi.mocked(homedir).mockReturnValue(home)
    vi.mocked(existsSync).mockImplementation((path) => path === ancestorConfig || actual.existsSync(path))
    vi.mocked(readFileSync).mockImplementation((path, ...rest) =>
      path === ancestorConfig ? JSON.stringify({ aggressive: true }) : actual.readFileSync(path, ...rest),
    )
    try {
      const config = resolveConfig(cwd, {})
      expect(config.aggressive).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(`Ignoring "aggressive" in ${ancestorConfig}`),
      )
    } finally {
      vi.mocked(existsSync).mockRestore()
      vi.mocked(readFileSync).mockRestore()
    }
  })

  it('keeps home-level protectedBranches when a repo-local .gitbroomrc exists', () => {
    const home = makeTempDir()
    const cwd = join(home, 'work', 'repo')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ protectedBranches: ['staging'], staleDays: 10 }))
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ protectedBranches: ['qa'], staleDays: 30 }))
    vi.mocked(homedir).mockReturnValue(home)

    const config = resolveConfig(cwd, {})
    expect(isProtectedBranch('staging', config)).toBe(true)
    expect(isProtectedBranch('qa', config)).toBe(true)
    expect(config.staleDays).toBe(30)
  })

  it('does not inherit home-level settings that a repo-local .gitbroomrc omits', () => {
    const home = makeTempDir()
    const cwd = join(home, 'work', 'repo')
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ staleDays: 10, aggressive: true }))
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ protectedBranches: ['qa'] }))
    vi.mocked(homedir).mockReturnValue(home)

    const config = resolveConfig(cwd, {})
    expect(config.staleDays).toBe(90)
    expect(config.aggressive).toBe(false)
    expect(isProtectedBranch('qa', config)).toBe(true)
  })

  it('applies home-level protectedBranches to a repo outside the home tree', () => {
    const home = makeTempDir()
    const repo = makeTempDir()
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ protectedBranches: ['staging'], staleDays: 10 }))
    writeFileSync(join(repo, '.gitbroomrc'), JSON.stringify({ staleDays: 30 }))
    vi.mocked(homedir).mockReturnValue(home)

    const config = resolveConfig(repo, {})
    expect(isProtectedBranch('staging', config)).toBe(true)
    expect(config.staleDays).toBe(30)
  })

  it('uses the home-level config as the settings source when a repo has no config', () => {
    const home = makeTempDir()
    const repo = makeTempDir()
    writeFileSync(join(home, '.gitbroomrc'), JSON.stringify({ protectedBranches: ['staging'], staleDays: 10 }))
    vi.mocked(homedir).mockReturnValue(home)

    const config = resolveConfig(repo, {})
    expect(isProtectedBranch('staging', config)).toBe(true)
    expect(config.staleDays).toBe(10)
  })

  it('does not treat a filesystem-root .gitbroomrc as home-level', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs')
    const home = makeTempDir()
    const rootConfig = resolve('/', '.gitbroomrc')
    vi.mocked(homedir).mockReturnValue(home)
    vi.mocked(existsSync).mockImplementation((path) => path === rootConfig || actual.existsSync(path))
    vi.mocked(readFileSync).mockImplementation((path, ...rest) =>
      path === rootConfig ? JSON.stringify({ aggressive: true }) : actual.readFileSync(path, ...rest),
    )
    try {
      const config = resolveConfig(resolve('/', 'srv', 'repo'), {})
      expect(config.aggressive).toBe(false)
      expect(warnSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining(`Ignoring "aggressive" in ${rootConfig}`),
      )
    } finally {
      vi.mocked(homedir).mockRestore()
      vi.mocked(existsSync).mockRestore()
      vi.mocked(readFileSync).mockRestore()
    }
  })

  it('still honors explicit CLI overrides for aggressive', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ aggressive: true }))

    const config = resolveConfig(cwd, { aggressive: true })

    expect(config.aggressive).toBe(true)
  })

  it('still honors explicit CLI overrides for dryRun', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ dryRun: true }))

    const config = resolveConfig(cwd, { dryRun: false })

    expect(config.dryRun).toBe(false)
  })

  it('does not share default branch naming state between resolutions', () => {
    const cwd = makeTempDir()
    const firstConfig = resolveConfig(cwd, {})
    const secondConfig = resolveConfig(cwd, {})

    firstConfig.branchNaming.allowedPrefixes.push('custom')
    firstConfig.branchNaming.ignorePatterns.push('generated/*')

    expect(secondConfig.branchNaming).toEqual({
      requireTicket: true,
      requirePrefix: true,
      ticketPattern: '[A-Z]+-\\d+',
      allowedPrefixes: ['feature', 'fix', 'bugfix', 'chore', 'docs', 'refactor', 'test'],
      ignorePatterns: [],
    })
  })

  it('allows CLI overrides to omit json so config-backed JSON stays enabled', () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ json: true }))

    const config = resolveConfig(cwd, { verbose: true })

    expect(config.json).toBe(true)
    expect(config.verbose).toBe(true)
  })

  it('parses schedule configuration with interval and log file', () => {
    const cwd = makeTempDir()
    writeFileSync(
      join(cwd, '.gitbroomrc'),
      JSON.stringify({
        schedule: {
          interval: 'daily',
          logFile: 'logs/git-broom.log',
        },
      }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.schedule).toEqual({
      interval: 'daily',
      logFile: 'logs/git-broom.log',
    })
  })

  it('parses configurable branch naming rules', () => {
    const cwd = makeTempDir()
    writeFileSync(
      join(cwd, '.gitbroomrc'),
      JSON.stringify({
        branchNaming: {
          requireTicket: false,
          requirePrefix: true,
          allowedPrefixes: ['work'],
          ignorePatterns: ['dependabot/*'],
        },
      }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.branchNaming).toEqual({
      requireTicket: false,
      requirePrefix: true,
      ticketPattern: '[A-Z]+-\\d+',
      allowedPrefixes: ['work'],
      ignorePatterns: ['dependabot/*'],
    })
  })

  it('falls back to default branch naming when ticketPattern is invalid', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(
      configPath,
      JSON.stringify({
        branchNaming: {
          ticketPattern: '[',
        },
      }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.branchNaming).toEqual({
      requireTicket: true,
      requirePrefix: true,
      ticketPattern: '[A-Z]+-\\d+',
      allowedPrefixes: ['feature', 'fix', 'bugfix', 'chore', 'docs', 'refactor', 'test'],
      ignorePatterns: [],
    })
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`),
    )
  })

  it('ignores config with an unsafe ticketPattern', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(
      configPath,
      JSON.stringify({ branchNaming: { ticketPattern: '(a+)+$' } }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.branchNaming.ticketPattern).toBe('[A-Z]+-\\d+')
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`),
    )
  })

  it('rejects adjacent unbounded ticket quantifiers', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(
      configPath,
      JSON.stringify({
        branchNaming: {
          ticketPattern: 'a{1,}a{1,}!',
        },
      }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.branchNaming.ticketPattern).toBe('[A-Z]+-\\d+')
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`),
    )
  })

  it('rejects hyphen-including character ranges and oversized bounded quantifiers', () => {
    for (const ticketPattern of [
      '[+-/]+-[+-/]+!',
      'a{0,1000000000}a{0,1000000000}!',
      '\\x2d+-\\x2d+!',
      '\\u002d+-\\u002d+!',
      '\\055+-\\055+!',
    ]) {
      const cwd = makeTempDir()
      writeFileSync(
        join(cwd, '.gitbroomrc'),
        JSON.stringify({ branchNaming: { ticketPattern } }),
      )

      const config = resolveConfig(cwd, {})

      expect(config.branchNaming.ticketPattern).toBe('[A-Z]+-\\d+')
    }
  })

  it('loads bracket-heavy ticket patterns without rejecting them', () => {
    const cwd = makeTempDir()
    const ticketPattern = '['.repeat(28) + ']'.repeat(28)
    writeFileSync(join(cwd, '.gitbroomrc'), JSON.stringify({ branchNaming: { ticketPattern } }))

    const config = resolveConfig(cwd, {})

    expect(config.branchNaming.ticketPattern).toBe(ticketPattern)
  })

  it('ignores invalid schedule configuration and falls back safely', () => {
    const cwd = makeTempDir()
    const configPath = join(cwd, '.gitbroomrc')
    writeFileSync(configPath, JSON.stringify({ schedule: { interval: 'hourly' } }))

    const config = resolveConfig(cwd, {})

    expect(config.schedule).toBeUndefined()
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining(`Ignoring invalid config file at ${configPath}`),
    )
  })

  it('keeps defaults when CLI overrides contain undefined values', () => {
    const cwd = makeTempDir()

    const config = resolveConfig(cwd, { staleDays: undefined, dryRun: false })

    expect(config.staleDays).toBe(90)
    expect(config.dryRun).toBe(false)
  })

  it('keeps protectedBranches and staleDays when branchNaming is invalid', () => {
    const cwd = makeTempDir()
    writeFileSync(
      join(cwd, '.gitbroomrc'),
      JSON.stringify({
        protectedBranches: ['staging', 'hotfix/*'],
        staleDays: 30,
        branchNaming: { ticketPattern: '(a|b)+', requireTicket: false },
      }),
    )

    const config = resolveConfig(cwd, {})

    expect(config.protectedBranches).toEqual(['staging', 'hotfix/*'])
    expect(config.staleDays).toBe(30)
    expect(config.branchNaming.ticketPattern).toBe(DEFAULT_BRANCH_NAMING.ticketPattern)
    expect(config.branchNaming.requireTicket).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('branchNaming.ticketPattern'),
    )
  })
})
