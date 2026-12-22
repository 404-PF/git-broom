import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from 'fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'path'

// Uses lstat so dangling symlinks count as existing entries.
export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

// True only when `target` lies strictly inside `root` (not equal to it, and not escaping it).
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// Symlinks are resolved so that lexical ancestry matches the real filesystem layout.
export function canonicalPath(path: string): string {
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

const MAX_SYMLINK_HOPS = 40

function isDanglingSymlink(path: string): boolean {
  return lstatSync(path).isSymbolicLink() && !existsSync(path)
}

interface HopBudget {
  hops: number
}

// Walks a symlink target in filesystem order so `..` applies to the directory the kernel would reach,
// not the lexically collapsed path (e.g. `alias/../x` with `alias -> nested/deep` is `nested/x`).
function resolveLinkTarget(base: string, target: string, budget: HopBudget): string {
  const root = parse(target).root
  let current = isAbsolute(target) ? root : base
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/
  for (const part of target.slice(root.length).split(separator)) {
    if (part === '' || part === '.') {
      continue
    }
    if (part === '..') {
      if (!existsSync(current) || !statSync(current).isDirectory()) {
        throw new Error(`Cannot resolve ${target}: ${current} is not a directory`)
      }
      current = dirname(current)
    } else {
      current = canonicalize(join(current, part), budget)
    }
  }
  return current
}

function canonicalize(path: string, budget: HopBudget): string {
  let current = path
  const missing: string[] = []
  while (!pathEntryExists(current) && dirname(current) !== current) {
    missing.unshift(basename(current))
    current = dirname(current)
  }
  if (!isDanglingSymlink(current)) {
    return resolve(realpathSync(current), ...missing)
  }
  if (budget.hops++ >= MAX_SYMLINK_HOPS) {
    throw new Error(`Too many levels of symbolic links resolving ${path}`)
  }
  const target = resolveLinkTarget(realpathSync(dirname(current)), readlinkSync(current), budget)
  return resolve(target, ...missing)
}

// Canonicalizes a path whose trailing components may not exist yet, so symlinks in existing ancestors are followed.
// A dangling symlink is replaced by its target so the containment checks apply to where the write actually lands.
export function realpathOfExistingPrefix(path: string): string {
  return canonicalize(path, { hops: 0 })
}
