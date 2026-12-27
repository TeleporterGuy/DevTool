const WINDOW_MS = 60_000
const MAX_RELOADS = 3

/**
 * Whether to reload a window whose renderer process ended. Without a reload the
 * window stays blank while main keeps running. Gives up after a few in a minute,
 * so a page that crashes as it loads doesn't loop.
 */
export function createRendererRecovery(now: () => number = Date.now): (reason: string) => boolean {
  let reloads: number[] = []
  return (reason) => {
    if (reason === 'clean-exit') return false
    const at = now()
    reloads = reloads.filter(time => at - time < WINDOW_MS)
    if (reloads.length >= MAX_RELOADS) return false
    reloads.push(at)
    return true
  }
}
