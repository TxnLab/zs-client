import { describe, expect, it } from 'vitest'

import {
  LANE_STEPS,
  railHeadingFor,
  railStateFor,
  railStepsForLane,
  stepIdsForLane,
  SYNC_STEPS,
  UNCHOSEN_STEPS,
  isRepairLane,
  type SyncLane,
} from './constants'

const LANES: readonly SyncLane[] = ['device2', 'folder', 'bucket', 'repair-keys', 'repair-cors']

describe('sync constants — the rail shows the path the user chose', () => {
  it('gives each lane the step list its screens actually walk', () => {
    expect(stepIdsForLane('device2')).toEqual(['paste', 'checks', 'done'])
    expect(stepIdsForLane('folder')).toEqual(['choose', 'folder', 'done'])
    expect(stepIdsForLane('bucket')).toEqual([
      'choose',
      'provider',
      'console',
      'keys',
      'checks',
      'done',
    ])
  })

  it('shows a generic three-beat outline before a lane is picked', () => {
    // Not the longest list: promising six steps to a user about to take three
    // is the abandonment the wizard exists to avoid.
    expect(stepIdsForLane(null)).toEqual(UNCHOSEN_STEPS)
    expect(stepIdsForLane(null)).toHaveLength(3)
  })

  it('gives every step in every lane a glyph, a title and a description', () => {
    // The rail renders all three unconditionally; a missing one is a blank node
    // or an empty active-step line, neither of which fails anywhere else.
    for (const lane of [...LANES, null]) {
      for (const step of railStepsForLane(lane)) {
        expect(step.title).toBeTruthy()
        expect(step.description).toBeTruthy()
        expect(step.icon).toBeTruthy()
      }
    }
  })

  it('walks done and active together, so the last step is where you stand', () => {
    // `done > active` on the final step would render it as walked past. The
    // Done screen is a place the user is standing and its node stays active —
    // the pulse is what gets suppressed there, not the state.
    for (const lane of LANES) {
      LANE_STEPS[lane].forEach((step, index) => {
        expect(railStateFor(lane, step)).toEqual({ active: index, done: index })
      })
    }
  })

  it('falls back to the start for a step that is not in the lane', () => {
    // `indexOf` answers −1, which would render every node upcoming and no
    // description at all — a rail that has silently gone blank.
    expect(railStateFor('device2', 'provider')).toEqual({ active: 0, done: 0 })
    expect(railStateFor('folder', 'keys')).toEqual({ active: 0, done: 0 })
  })

  it('gives every lane a two-line heading, and the unchosen state its own', () => {
    expect(railHeadingFor(null).title).toEqual(['Same chats,', 'every device.'])
    for (const lane of LANES) {
      const heading = railHeadingFor(lane)
      expect(heading.title).toHaveLength(2)
      expect(heading.title[0]).toBeTruthy()
      expect(heading.title[1]).toBeTruthy()
      expect(heading.sub).toBeTruthy()
    }
  })

  it('keeps Connect out of every real lane', () => {
    // It is a placeholder beat for a path not yet chosen. Reaching a lane list
    // would mean the rail names a step no screen implements.
    expect(SYNC_STEPS.connect).toBeTruthy()
    for (const lane of LANES) expect(LANE_STEPS[lane]).not.toContain('connect')
  })
})

describe('sync constants — the repair lanes', () => {
  it('is two beats: what broke, then the checks', () => {
    // The whole point of the lane. A repair entered on the six-beat setup lane
    // showed a rail promising Choose, Provider and Console — steps this user
    // finished when they first connected, and cannot meaningfully redo.
    expect(LANE_STEPS['repair-keys']).toEqual(['keys', 'checks'])
    expect(LANE_STEPS['repair-cors']).toEqual(['cors', 'checks'])
  })

  it('never offers Done, because a repair hands nothing to anyone', () => {
    // Done exists to pass a bucket to the next device. A mended connection is
    // the one the user already had; there is nothing to hand over.
    for (const lane of ['repair-keys', 'repair-cors'] as const) {
      expect(stepIdsForLane(lane)).not.toContain('done')
    }
  })

  it('names what is being mended rather than what is being built', () => {
    expect(railHeadingFor('repair-keys').title.join(' ')).toContain('Replace')
    expect(railHeadingFor('repair-cors').title.join(' ')).toContain('CORS')
    // The bucket is not in question on either lane, and saying so is what
    // stops the screen reading as a fresh setup.
    expect(railHeadingFor('repair-keys').sub).toContain('still yours')
  })

  it('walks both beats without falling back to the start', () => {
    // `railStateFor` answers 0 for a step outside the lane, which would render
    // the checks beat as though the user were still on the first one.
    expect(railStateFor('repair-cors', 'cors')).toEqual({ active: 0, done: 0 })
    expect(railStateFor('repair-cors', 'checks')).toEqual({ active: 1, done: 1 })
    expect(railStateFor('repair-keys', 'keys')).toEqual({ active: 0, done: 0 })
    expect(railStateFor('repair-keys', 'checks')).toEqual({ active: 1, done: 1 })
  })

  it('tells a repair from a setup', () => {
    expect(isRepairLane('repair-keys')).toBe(true)
    expect(isRepairLane('repair-cors')).toBe(true)
    for (const lane of ['device2', 'folder', 'bucket'] as const) {
      expect(isRepairLane(lane)).toBe(false)
    }
    expect(isRepairLane(null)).toBe(false)
  })
})
