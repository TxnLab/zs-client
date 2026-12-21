// The serialized match is {i:"<route id>",u:<ms>,s:"<status>",...}. Matching
// the whole prefix keeps the replacement to that one field.
const MATCH_TIME = /(\{i:"[^"]*",u:)\d+(,s:")/g

/**
 * The prerendered SPA shell with the time in every dehydrated route match set
 * to `commitSeconds`. Throws when the shell has no such time, which means
 * TanStack changed how it serializes one: fail rather than publish a bundle
 * that no longer rebuilds to its CID.
 */
export function pinShell(shell: string, commitSeconds: number): string {
  if (!Number.isSafeInteger(commitSeconds) || commitSeconds <= 0) {
    throw new Error(`pinShell: not a commit time: ${commitSeconds}`)
  }
  let pinned = 0
  const out = shell.replace(MATCH_TIME, (_, head: string, tail: string) => {
    pinned++
    return `${head}${commitSeconds * 1000}${tail}`
  })
  if (pinned === 0) {
    throw new Error('pinShell: no route-match time in the shell; update this for the new format')
  }
  return out
}
