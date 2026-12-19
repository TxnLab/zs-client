// How much of a file one read shows: whole lines from the requested start
// until the next would pass the room left, then a note naming the line to
// read on from. The cut is ours, at a line boundary, so the model knows
// exactly what it saw; the façade's own cap (CONNECTOR_OUTPUT_CHARS) would cut
// mid-line and advise narrowing a query, which is wrong advice for a read.
// Shared by drive__read and folder__read. Pure.

/** A read's whole result, header included, stays under the façade's 12k cap. */
export const READ_WINDOW_CHARS = 11_000
/** What a read's header rows and note take beside its lines. */
export const READ_HEADER_SLACK = 1_000

/**
 * The lines' room for a read allowed `maxChars` in all (the turn budget's
 * allowance). Without one, today's window.
 */
export function readWindowFor(maxChars: number | undefined): number {
  return maxChars === undefined ? READ_WINDOW_CHARS : Math.max(0, maxChars - READ_HEADER_SLACK)
}

export interface LineWindow {
  /** The lines shown, joined by newlines. */
  text: string
  /** The last line shown, 1-based. */
  last: number
  /** Says where to read on, or null when every requested line was shown. */
  note: string | null
}

/**
 * Lines `start`..`end` (1-based, inclusive, already validated against
 * `lines`) that fit in `room` characters. `tool` is named in the note.
 */
export function windowLines(
  lines: readonly string[],
  start: number,
  end: number,
  room: number,
  tool: string,
): LineWindow {
  const shown: string[] = []
  let used = 0
  for (let n = start; n <= end; n++) {
    const line = lines[n - 1]
    const cost = line.length + 1
    if (used + cost > room) {
      // One line longer than the whole budget: show its start rather than nothing.
      if (shown.length === 0) shown.push(line.slice(0, room))
      break
    }
    shown.push(line)
    used += cost
  }
  const last = start + shown.length - 1
  const cutLine = shown.length === 1 && shown[0].length < lines[start - 1].length
  let note: string | null = null
  if (cutLine) {
    // Past the last line there is nothing to read on to: say so, rather than
    // name a line a read would refuse.
    note =
      start < lines.length
        ? `[Line ${start} is longer than one read can show; this is its start. ` +
          `Call ${tool} with startLine ${start + 1} to read on.]`
        : `[Line ${start}, the last, is longer than one read can show; this is its start.]`
  } else if (last < end) {
    // An instruction, not a status line: glm-4.7 read "Showing lines 1–381"
    // as the whole file and answered as if it had read it all.
    note =
      `[This is only part of the file: lines ${start}–${last} of ${lines.length}. ` +
      `Call ${tool} with startLine ${last + 1} to read the rest, ` +
      `or say in your answer which lines you read.]`
  }
  return { text: shown.join('\n'), last, note }
}
