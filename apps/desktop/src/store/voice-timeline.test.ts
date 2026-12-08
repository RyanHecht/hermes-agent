import type { VoiceTranscriptListedCall } from '@hermes/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $voiceCalls, noteLiveUtterances, refreshVoiceTimeline, resetVoiceTimelineForTests } from './voice-timeline'

const mocks = vi.hoisted(() => ({
  gateway: { request: () => Promise.resolve() } as null | { request: () => Promise<unknown> },
  requestForOwnedSession: vi.fn()
}))

vi.mock('@/store/gateway', () => ({ $gateway: { get: () => mocks.gateway } }))
vi.mock('@/store/session-states', () => ({ requestForOwnedSession: mocks.requestForOwnedSession }))

const served = (callId: string, began: number, ids: string[]): VoiceTranscriptListedCall => ({
  began_at: began,
  call_id: callId,
  ended_at: began + ids.length,
  surface: 'voice-live',
  utterances: ids.map((id, index) => ({
    id,
    seq: index + 1,
    speaker: index % 2 ? 'assistant' : 'user',
    spoken_at: began + index,
    text: `${callId} ${id}`
  }))
})

describe('voice timeline store', () => {
  beforeEach(() => resetVoiceTimelineForTests())
  afterEach(() => vi.clearAllMocks())

  it('reads every page, oldest call first, from the session owner', async () => {
    mocks.requestForOwnedSession
      .mockResolvedValueOnce({ calls: [served('c2', 200, ['u1'])], next_before: 200 })
      .mockResolvedValueOnce({ calls: [served('c1', 100, ['u1', 'a2'])], next_before: null })

    await refreshVoiceTimeline('rt-1')

    expect(mocks.requestForOwnedSession.mock.calls.map(([sid, , method, params]) => [sid, method, params])).toEqual([
      ['rt-1', 'voice.transcript.list', { limit: 20, session_id: 'rt-1' }],
      ['rt-1', 'voice.transcript.list', { before: 200, limit: 20, session_id: 'rt-1' }]
    ])
    expect($voiceCalls.get()['rt-1']?.map(call => call.call_id)).toEqual(['c1', 'c2'])
  })

  it("keeps a running call's lines the backend has not returned yet", async () => {
    noteLiveUtterances('rt-1', 'c1', [{ ago_ms: 0, id: 'u3', seq: 3, speaker: 'user', text: 'just said' }], 300_000)
    mocks.requestForOwnedSession.mockResolvedValueOnce({ calls: [served('c1', 100, ['u1', 'a2'])], next_before: null })

    await refreshVoiceTimeline('rt-1')

    expect($voiceCalls.get()['rt-1']?.[0].utterances.map(line => line.id)).toEqual(['u1', 'a2', 'u3'])
  })

  it('places a live line by when it began, and a re-send never moves it', () => {
    noteLiveUtterances('rt-1', 'c1', [{ ago_ms: 2_000, id: 'u1', seq: 1, speaker: 'user', text: 'hel' }], 10_000)
    noteLiveUtterances(
      'rt-1',
      'c1',
      [{ ago_ms: 9_000, delegation_id: 'del_1', id: 'u1', seq: 1, speaker: 'user', text: 'hello there' }],
      17_000
    )

    const [line] = $voiceCalls.get()['rt-1']![0].utterances
    expect(line).toMatchObject({ delegation_id: 'del_1', spoken_at: 8, text: 'hello there' })
  })

  it('stops asking a backend that has no list method, and keeps what it showed on other failures', async () => {
    noteLiveUtterances('rt-1', 'c1', [{ ago_ms: 0, id: 'u1', seq: 1, speaker: 'user', text: 'kept' }], 1_000)
    mocks.requestForOwnedSession.mockRejectedValueOnce(new Error('timeout'))
    await refreshVoiceTimeline('rt-1')
    expect($voiceCalls.get()['rt-1']?.[0].utterances[0].text).toBe('kept')

    mocks.requestForOwnedSession.mockRejectedValueOnce(Object.assign(new Error('nope'), { code: -32601 }))
    await refreshVoiceTimeline('rt-1')
    await refreshVoiceTimeline('rt-1')
    expect(mocks.requestForOwnedSession).toHaveBeenCalledTimes(2)
  })

  it('drops a read a newer one superseded', async () => {
    let finishOld: (value: unknown) => void = () => undefined
    mocks.requestForOwnedSession
      .mockImplementationOnce(() => new Promise(resolve => (finishOld = resolve)))
      .mockResolvedValueOnce({ calls: [served('new', 300, ['u1'])], next_before: null })

    const old = refreshVoiceTimeline('rt-1')
    await refreshVoiceTimeline('rt-1')
    finishOld({ calls: [served('old', 100, ['u1'])], next_before: null })
    await old

    expect($voiceCalls.get()['rt-1']?.map(call => call.call_id)).toEqual(['new'])
  })
})
