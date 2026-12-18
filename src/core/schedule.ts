import type { ScheduleInterval } from '../types/index.js'

const INTERVAL_MS: Record<ScheduleInterval, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
  monthly: 30 * 24 * 60 * 60 * 1000,
}

export function intervalToMs(interval: ScheduleInterval): number {
  return INTERVAL_MS[interval]
}

const MAX_TIMER_DELAY_MS = 2_147_483_647

// Delays above MAX_TIMER_DELAY_MS overflow to 1ms in Node, so long intervals are chunked.
export function startRepeatingTimer(intervalMs: number, onTick: () => void): () => void {
  let handle: ReturnType<typeof setTimeout> | undefined
  // Monotonic absolute deadline: blocked event loops don't stretch the interval, and wall-clock changes don't affect it.
  let deadline = performance.now() + intervalMs

  const arm = () => {
    const delayMs = Math.min(Math.max(deadline - performance.now(), 0), MAX_TIMER_DELAY_MS)
    handle = setTimeout(() => {
      if (performance.now() < deadline) {
        arm()
        return
      }
      deadline = performance.now() + intervalMs
      arm()
      onTick()
    }, delayMs)
  }

  arm()
  return () => clearTimeout(handle)
}

