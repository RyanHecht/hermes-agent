import type { VoiceTranscriptListedCall } from '@hermes/shared'

/**
 * Where a live voice call's lines go in the chat thread (display only).
 *
 * The record (`voice.transcript.list`) holds every utterance of a call. Most
 * never became a chat row: the voice model heard or said them alone. Those are
 * shown as quiet "voice only" lines, placed by when they were said: before the
 * first turn that began later, or after the last turn. An utterance that became
 * a Hermes turn is already the user's bubble, so it is not repeated; that bubble
 * gets a "from voice" mark instead. The voice's retelling of Hermes's answer is
 * kept, as a "spoken summary".
 */

/** One turn of the rendered thread: its first message's id, when it began (unix
 *  seconds; null when unknown) and, for a user turn, what the user said. */
export interface TimelineTurn {
  id: string
  startedAt: null | number
  userText?: string
}

export type VoiceLineKind = 'spoken-summary' | 'voice-only'

export interface VoiceLine {
  id: string
  kind: VoiceLineKind
  speaker: 'assistant' | 'user'
  spokenAt: number
  text: string
}

/** A run of one call's lines between two turns. `header` marks the call's first run; `latest` is the
 *  call's (every run of the newest call is open by default, not only the first). */
export interface VoiceSegment {
  callId: string
  header: null | { beganAt: number; endedAt: number; latest: boolean }
  key: string
  latest: boolean
  lines: VoiceLine[]
}

export interface VoicePlacement {
  /** Segments to show before the turn with that id. */
  before: Map<string, VoiceSegment[]>
  /** User turns that came from a call (the delegated utterance's bubble). */
  fromVoice: Set<string>
  /** Segments after the last turn. */
  tail: VoiceSegment[]
}

export const EMPTY_VOICE_PLACEMENT: VoicePlacement = { before: new Map(), fromVoice: new Set(), tail: [] }

/** A delegated utterance's bubble is written when the delegation is submitted, after the user began
 *  speaking; allow for a long utterance and a slow submit, and a little clock jitter the other way. */
const DELEGATION_MATCH_AFTER_S = 180
const DELEGATION_MATCH_BEFORE_S = 5

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim()

/** The user turn each delegated user utterance became: same words first, else the first unclaimed
 *  user turn in the window after it was said. */
function matchDelegations(turns: readonly TimelineTurn[], calls: readonly VoiceTranscriptListedCall[]): Set<string> {
  const claimed = new Set<string>()
  const userTurns = turns.filter(turn => turn.userText !== undefined && turn.startedAt !== null)

  for (const call of calls) {
    for (const utterance of call.utterances) {
      if (utterance.speaker !== 'user' || !utterance.delegation_id) {
        continue
      }

      const inWindow = userTurns.filter(
        turn =>
          !claimed.has(turn.id) &&
          turn.startedAt! >= utterance.spoken_at - DELEGATION_MATCH_BEFORE_S &&
          turn.startedAt! <= utterance.spoken_at + DELEGATION_MATCH_AFTER_S
      )

      const said = normalize(utterance.text)
      const match = inWindow.find(turn => normalize(turn.userText ?? '') === said) ?? inWindow[0]

      if (match) {
        claimed.add(match.id)
      }
    }
  }

  return claimed
}

function lineOf(utterance: VoiceTranscriptListedCall['utterances'][number]): null | VoiceLine {
  if (utterance.delegation_id && utterance.speaker === 'user') {
    return null
  }

  return {
    id: utterance.id,
    kind: utterance.delegation_id ? 'spoken-summary' : 'voice-only',
    speaker: utterance.speaker,
    spokenAt: utterance.spoken_at,
    text: utterance.text
  }
}

/** The index of the first turn that began after `at`; `turns.length` when none did. A turn with no
 *  time (a just-sent bubble) counts as later than anything already said. */
function turnAfter(turns: readonly TimelineTurn[], at: number): number {
  const index = turns.findIndex(turn => turn.startedAt === null || turn.startedAt > at)

  return index === -1 ? turns.length : index
}

/**
 * Place `calls` among `turns`. `showVoiceOnly` false keeps only the call headers and the spoken
 * summaries; the "from voice" marks always stay.
 */
export function placeVoiceCalls(
  turns: readonly TimelineTurn[],
  calls: readonly VoiceTranscriptListedCall[],
  showVoiceOnly = true
): VoicePlacement {
  if (!calls.length) {
    return EMPTY_VOICE_PLACEMENT
  }

  const before = new Map<string, VoiceSegment[]>()
  const tail: VoiceSegment[] = []
  const latestBegan = Math.max(...calls.map(call => call.began_at))

  for (const call of calls) {
    let segment: null | VoiceSegment = null
    let slot = -1

    const header = { beganAt: call.began_at, endedAt: call.ended_at, latest: call.began_at === latestBegan }

    for (const utterance of call.utterances) {
      const line = lineOf(utterance)

      if (!line || (line.kind === 'voice-only' && !showVoiceOnly)) {
        continue
      }

      const at = turnAfter(turns, line.spokenAt)

      if (!segment || at !== slot) {
        slot = at
        segment = {
          callId: call.call_id,
          header: null,
          key: `${call.call_id}:${line.id}`,
          latest: header.latest,
          lines: []
        }
        const target = at < turns.length ? turns[at].id : null

        if (target === null) {
          tail.push(segment)
        } else {
          before.set(target, [...(before.get(target) ?? []), segment])
        }
      }

      segment.lines.push(line)
    }

    const first = firstSegmentOf(call.call_id, turns, before, tail)

    if (first) {
      first.header = header
    } else {
      // Nothing to show (every line hidden or delegated): the header alone still says a call happened.
      const at = turnAfter(turns, call.began_at)

      const lone: VoiceSegment = {
        callId: call.call_id,
        header,
        key: `${call.call_id}:header`,
        latest: header.latest,
        lines: []
      }

      if (at < turns.length) {
        before.set(turns[at].id, [lone, ...(before.get(turns[at].id) ?? [])])
      } else {
        tail.push(lone)
      }
    }
  }

  return { before, fromVoice: matchDelegations(turns, calls), tail }
}

function firstSegmentOf(
  callId: string,
  turns: readonly TimelineTurn[],
  before: Map<string, VoiceSegment[]>,
  tail: VoiceSegment[]
): null | VoiceSegment {
  for (const turn of turns) {
    const found = before.get(turn.id)?.find(segment => segment.callId === callId)

    if (found) {
      return found
    }
  }

  return tail.find(segment => segment.callId === callId) ?? null
}

/** Whole minutes a call lasted, at least 1. */
export function callMinutes(beganAt: number, endedAt: number): number {
  return Math.max(1, Math.round((endedAt - beganAt) / 60))
}
