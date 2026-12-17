import { lstatSync } from 'fs'
import { isAbsolute, relative, sep } from 'path'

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
