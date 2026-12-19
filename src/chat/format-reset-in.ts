/**
 * Renders a wall-clock deadline (absolute ms) as a coarse "in N hours" /
 * "in N minutes" phrase for status copy. Rounds UP so the copy never invites a
 * return that is still too early, and stays coarse because the underlying window
 * is up to a full day — a live second-by-second countdown would be false
 * precision on a surface the user isn't watching.
 *
 * Shared by the composer free-quota notice and the profile-menu allowance line.
 */
export function formatResetIn(at: number): string {
  const ms = Math.max(0, at - Date.now())
  const minutes = Math.ceil(ms / 60_000)
  if (minutes <= 1) return 'a moment'
  if (minutes < 60) return `${minutes} minutes`
  const hours = Math.ceil(minutes / 60)
  return hours === 1 ? 'an hour' : `${hours} hours`
}
