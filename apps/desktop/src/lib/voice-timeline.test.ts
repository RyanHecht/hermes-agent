import type { VoiceTranscriptListedCall } from '@hermes/shared'
import { describe, expect, it } from 'vitest'

import { callMinutes, placeVoiceCalls, type TimelineTurn, type VoiceSegment } from './voice-timeline'

type Line = VoiceTranscriptListedCall['utterances'][number]

const line = (id: string, speaker: 'assistant' | 'user', text: string, at: number, delegation?: string): Line => ({
  id,
  seq: Number(id.slice(1)),
  speaker,
  spoken_at: at,
  text,
  ...(delegation ? { delegation_id: delegation } : {})
})

const call = (callId: string, utterances: Line[]): VoiceTranscriptListedCall => ({
  began_at: Math.min(...utterances.map(item => item.spoken_at)),
  call_id: callId,
  ended_at: Math.max(...utterances.map(item => item.spoken_at)),
  surface: 'voice-live',
  utterances
})

const texts = (segments: readonly VoiceSegment[] | undefined) =>
  (segments ?? []).flatMap(segment => segment.lines.map(item => `${item.kind}:${item.text}`))

// A call at t=100..190: two lines the voice handled alone, then a request it handed to Hermes
// (the user turn at t=131), then the voice retelling Hermes's answer, then a goodbye.
const CALL = call('c1', [
  line('u1', 'user', 'what time is it in Tokyo', 100),
  line('a2', 'assistant', "It's 9pm in Tokyo.", 104),
  line('u3', 'user', 'Check the build on main', 120, 'del_1'),
  line('a4', 'assistant', 'The build is green.', 160, 'del_1'),
  line('u5', 'user', 'thanks, bye', 190)
])

const TURNS: TimelineTurn[] = [
  { id: 'typed', startedAt: 50, userText: 'earlier typed question' },
  { id: 'from-call', startedAt: 131, userText: 'Check the build on main' },
  { id: 'later', startedAt: 500, userText: 'a typed follow-up' }
]

describe('placeVoiceCalls', () => {
  it('places what only the voice heard or said between the turns, by when it was said', () => {
    const placed = placeVoiceCalls(TURNS, [CALL])

    expect(texts(placed.before.get('from-call'))).toEqual([
      'voice-only:what time is it in Tokyo',
      "voice-only:It's 9pm in Tokyo."
    ])
    // Said while Hermes worked and after: after that turn, before the next.
    expect(texts(placed.before.get('later'))).toEqual(['spoken-summary:The build is green.', 'voice-only:thanks, bye'])
    expect(placed.before.get('typed')).toBeUndefined()
    expect(placed.tail).toEqual([])
  })

  it('never repeats a delegated request: its chat bubble is marked as from voice instead', () => {
    const placed = placeVoiceCalls(TURNS, [CALL])

    expect(texts([...placed.before.values()].flat())).not.toContain('voice-only:Check the build on main')
    expect([...placed.fromVoice]).toEqual(['from-call'])
  })

  it('matches a delegated request to its bubble by its words before its time', () => {
    const turns: TimelineTurn[] = [
      { id: 'typed-meanwhile', startedAt: 125, userText: 'something typed' },
      { id: 'from-call', startedAt: 140, userText: 'check the build  on MAIN' }
    ]

    expect([...placeVoiceCalls(turns, [CALL]).fromVoice]).toEqual(['from-call'])
  })

  it('puts a call after the last turn at the end, and a header on its first run only', () => {
    const placed = placeVoiceCalls([{ id: 'typed', startedAt: 50, userText: 'hi' }], [CALL])

    expect(placed.tail).toHaveLength(1)
    expect(placed.tail[0].header).toEqual({ beganAt: 100, endedAt: 190, latest: true })

    const split = placeVoiceCalls(TURNS, [CALL])

    expect(split.before.get('from-call')?.[0].header).not.toBeNull()
    expect(split.before.get('later')?.[0].header).toBeNull()
    // A later run of the newest call is open by default too, though it has no header.
    expect(split.before.get('later')?.[0].latest).toBe(true)
  })

  it('hides voice-only lines on request but keeps the header, the spoken summary and the marks', () => {
    const placed = placeVoiceCalls(TURNS, [CALL], false)

    expect(texts([...placed.before.values()].flat())).toEqual(['spoken-summary:The build is green.'])
    expect(placed.before.get('later')?.[0].header).toMatchObject({ beganAt: 100 })
    expect([...placed.fromVoice]).toEqual(['from-call'])
  })

  it('keeps a header for a call with nothing left to show', () => {
    const silent = call('c2', [line('u1', 'user', 'hey', 600)])
    const placed = placeVoiceCalls(TURNS, [silent], false)

    expect(placed.tail).toEqual([
      { callId: 'c2', header: { beganAt: 600, endedAt: 600, latest: true }, key: 'c2:header', latest: true, lines: [] }
    ])
  })

  it('marks only the newest call as latest (expanded by default)', () => {
    const older = call('c0', [line('u1', 'user', 'old call', 10)])
    const placed = placeVoiceCalls(TURNS, [older, CALL])

    expect(placed.before.get('typed')?.[0].header?.latest).toBe(false)
    expect(placed.before.get('from-call')?.[0].header?.latest).toBe(true)
  })

  it('shows a chat that holds only a call', () => {
    expect(texts(placeVoiceCalls([], [CALL]).tail)).toHaveLength(4)
  })
})

describe('callMinutes', () => {
  it('rounds to whole minutes, at least one', () => {
    expect(callMinutes(0, 10)).toBe(1)
    expect(callMinutes(0, 12 * 60 + 20)).toBe(12)
  })
})
