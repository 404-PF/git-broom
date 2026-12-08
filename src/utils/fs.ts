import { lstatSync } from 'fs'

// Uses lstat so dangling symlinks count as existing entries.
export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}
