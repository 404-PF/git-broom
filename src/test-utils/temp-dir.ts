import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

export function makeTempDir(prefix: string) {
  return mkdtempSync(join(tmpdir(), `git-broom-${prefix}-`))
}
