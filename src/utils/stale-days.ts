export const STALE_DAYS_MESSAGE = 'Must be a positive integer.'

export function isValidStaleDays(days: number): boolean {
  return Number.isInteger(days) && days >= 1
}
