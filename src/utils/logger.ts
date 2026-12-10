import chalk from 'chalk'

export const logger = {
  info(msg: string) {
    console.log(chalk.blue('ℹ'), msg)
  },

  success(msg: string) {
    console.log(chalk.green('✓'), msg)
  },

  warn(msg: string) {
    console.log(chalk.yellow('⚠'), msg)
  },

  warnStderr(msg: string) {
    console.error(chalk.yellow('⚠'), msg)
  },

  error(msg: string) {
    console.error(chalk.red('✗'), msg)
  },

  debug(msg: string) {
    console.log(chalk.gray('▸'), msg)
  },

  header(title: string) {
    console.log()
    console.log(chalk.bold.cyan(`🧹 ${title}`))
    console.log(chalk.gray('─'.repeat(40)))
  },

  table(rows: string[][]) {
    const colWidths: number[] = []
    for (const row of rows) {
      for (let i = 0; i < row.length; i++) {
        colWidths[i] = Math.max(colWidths[i] ?? 0, visibleLength(row[i]))
      }
    }
    for (const row of rows) {
      const padded = row
        .map((cell, i) => cell + ' '.repeat(Math.max(0, (colWidths[i] ?? 0) - visibleLength(cell))))
        .join('  ')
      console.log(padded)
    }
  },

  summary(deleted: number, reclaimed: number, failed = 0) {
    console.log()
    if (failed > 0) {
      console.log(chalk.bold.red('─'.repeat(40)))
      console.log(chalk.bold.red(`✗ Cleaned ${deleted} branches, ${failed} failed, reclaimed ${formatBytes(reclaimed)}`))
      return
    }
    console.log(chalk.bold.green('─'.repeat(40)))
    console.log(chalk.bold.green(`✓ Cleaned ${deleted} branches, reclaimed ${formatBytes(reclaimed)}`))
  },

  json(data: unknown) {
    console.log(JSON.stringify(data, null, 2))
  },
}

type HumanLogger = Omit<typeof logger, 'json'>

const noop = () => {}
const silentHumanLogger: HumanLogger = {
  info: noop,
  success: noop,
  warn: noop,
  warnStderr: noop,
  error: noop,
  debug: noop,
  header: noop,
  table: noop,
  summary: noop,
}

export function humanLog(config: { json: boolean }): HumanLogger {
  return config.json ? silentHumanLogger : logger
}

const ANSI_PATTERN = /\u001b\[[0-9;]*m/g

function visibleLength(text: string): number {
  return text.replace(ANSI_PATTERN, '').length
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** i).toFixed(1)} ${units[i]}`
}
