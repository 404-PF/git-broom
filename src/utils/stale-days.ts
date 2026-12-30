export const STALE_DAYS_MESSAGE = 'Must be a positive integer.'

export function isValidStaleDays(days: number): boolean {
  return Number.isInteger(days) && days >= 1
}

export function parseStaleDaysInput(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null
  }

  const days = Number(value)
  return Number.isSafeInteger(days) && isValidStaleDays(days) ? days : null
}
