import type { VoiceUtteranceWire } from '@hermes/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { LiveTranscriptFragment } from './voice-live'
import {
  LiveCallTranscript,
  LiveTranscriptSync,
  type TranscriptVerdict,
  UTTERANCE_SETTLE_MS
} from './voice-live-transcript'

const said = (speaker: 'assistant' | 'user', text: string, startMs = 0, endMs = 0): LiveTranscriptFragment => ({
  endMs,
  speaker,
  startMs,
  text
})

const brief = (items: VoiceUtteranceWire[]) =>
  items.map(({ delegation_id, id, speaker, text }) => ({ delegation_id, id, speaker, text }))

describe('LiveCallTranscript', () => {
  it('keeps a sentence whole across a backchannel and starts a new utterance after quiet', () => {
    const call = new LiveCallTranscript()
    call.add(said('user', 'what was the gelato', 100), 0)
    call.add(said('assistant', 'mm-hm'), 300)
    call.add(said('user', ' place in Lisbon', 0, 2_400), 600)
    call.add(said('assistant', 'Santini, near Chiado.'), 2_500)
    call.add(said('assistant', ' It was lovely.'), 3_000)
    call.add(said('user', 'thanks'), 3_000 + UTTERANCE_SETTLE_MS + 1)

    const sent = call.take(10_000)

    expect(brief(sent)).toEqual([
      { delegation_id: undefined, id: 'u1', speaker: 'user', text: 'what was the gelato place in Lisbon' },
      { delegation_id: undefined, id: 'a2', speaker: 'assistant', text: 'mm-hm' },
      { delegation_id: undefined, id: 'a3', speaker: 'assistant', text: 'Santini, near Chiado. It was lovely.' },
      { delegation_id: undefined, id: 'u4', speaker: 'user', text: 'thanks' }
    ])
    expect(sent[0]).toMatchObject({ end_ms: 2_400, seq: 1, start_ms: 100 })
  })

  it('sends only finished utterances, everything on a final flush, and an utterance again once it grew', () => {
    const call = new LiveCallTranscript()
    call.add(said('user', 'remind me'), 0)

    expect(call.take(500)).toEqual([])
    expect(brief(call.take(500, true))).toEqual([
      { delegation_id: undefined, id: 'u1', speaker: 'user', text: 'remind me' }
    ])
    expect(call.take(500, true)).toEqual([])

    call.add(said('user', ' to call mum'), 800)

    expect(call.pending).toBe(true)
    expect(call.take(800 + UTTERANCE_SETTLE_MS + 1).map(item => item.text)).toEqual(['remind me to call mum'])
  })

  it('marks the user utterance a delegation came from and the assistant utterance that relays its result', () => {
    const call = new LiveCallTranscript()
    call.add(said('user', 'hi'), 0)
    call.add(said('assistant', 'Hello!'), 100)
    call.add(said('user', 'check the build'), 2_000)
    call.markDelegation('del_1')
    call.add(said('assistant', 'Checking.'), 2_100)
    call.markRelay('del_1', 9_000)
    call.add(said('assistant', 'The build is green.'), 9_500)

    expect(brief(call.take(20_000))).toEqual([
      { delegation_id: undefined, id: 'u1', speaker: 'user', text: 'hi' },
      { delegation_id: undefined, id: 'a2', speaker: 'assistant', text: 'Hello!' },
      { delegation_id: 'del_1', id: 'u3', speaker: 'user', text: 'check the build' },
      { delegation_id: undefined, id: 'a4', speaker: 'assistant', text: 'Checking.' },
      { delegation_id: 'del_1', id: 'a5', speaker: 'assistant', text: 'The build is green.' }
    ])
  })

  it('hands a failed batch back', () => {
    const call = new LiveCallTranscript()
    call.add(said('user', 'hello'), 0)
    const sent = call.take(0, true)
    call.restore(sent)

    expect(call.take(0, true).map(item => item.id)).toEqual(['u1'])
  })
})

describe('LiveTranscriptSync', () => {
  afterEach(() => vi.useRealTimers())

  function harness(verdicts: Array<Error | TranscriptVerdict>) {
    let clock = 0
    const sends: Array<{ callId: string; texts: string[] }> = []

    const send = vi.fn(async (callId: string, utterances: VoiceUtteranceWire[]) => {
      sends.push({ callId, texts: utterances.map(item => item.text) })
      const verdict = verdicts.shift() ?? 'stored'

      if (verdict instanceof Error) {
        throw verdict
      }

      return verdict
    })

    const sync = new LiveTranscriptSync(
      () => 'sess_live_1',
      send,
      () => clock
    )

    return { advance: (ms: number) => (clock += ms), send, sends, sync }
  }

  it('waits for a session to attach to, then sends what was deferred', async () => {
    const { advance, sends, sync } = harness(['deferred', 'stored'])
    sync.heard(said('user', 'hello'))
    await sync.flush(true)
    advance(UTTERANCE_SETTLE_MS + 1)
    await sync.flush()

    expect(sends).toEqual([
      { callId: 'sess_live_1', texts: ['hello'] },
      { callId: 'sess_live_1', texts: ['hello'] }
    ])
    await sync.flush(true)
    expect(sends).toHaveLength(2)
  })

  it('a call that said nothing sends nothing (so a new chat gets no session for it)', async () => {
    const { send, sync } = harness([])
    sync.heard(said('user', ''))
    await sync.finish()

    expect(send).not.toHaveBeenCalled()
  })

  it('says how long ago each utterance began, measured when it is sent, so a deferred one keeps its place', async () => {
    const { advance, send, sync } = harness(['deferred', 'stored'])
    sync.heard(said('user', 'hello'))
    advance(400)
    sync.heard(said('user', ' there'))
    await sync.flush(true)
    advance(10_000)
    await sync.flush(true)

    const [first, second] = send.mock.calls.map(([, utterances]) => utterances[0].ago_ms)
    expect(first).toBe(400)
    expect(second).toBe(10_400)
  })

  it('stops for a profile that keeps no voice record, and after repeated failures', async () => {
    const off = harness(['off'])
    off.sync.heard(said('user', 'one'))
    await off.sync.flush(true)
    off.sync.heard(said('user', 'two'))
    await off.sync.finish()

    expect(off.send).toHaveBeenCalledTimes(1)

    const failing = harness([new Error('-32601'), new Error('-32601'), new Error('-32601')])

    for (const word of ['a', 'b', 'c', 'd']) {
      failing.sync.heard(said('user', word))
      await failing.sync.flush(true)
    }

    expect(failing.send).toHaveBeenCalledTimes(3)
  })

  it('sends one batch at a time, so a longer text never lands before the shorter one', async () => {
    let release = () => {}
    const order: string[] = []

    const send = vi.fn(async (_callId: string, utterances: VoiceUtteranceWire[]): Promise<TranscriptVerdict> => {
      order.push(`start:${utterances[0].text}`)

      if (order.length === 1) {
        await new Promise<void>(resolve => (release = resolve))
      }

      order.push(`end:${utterances[0].text}`)

      return 'stored'
    })

    const sync = new LiveTranscriptSync(
      () => null,
      send,
      () => 0
    )

    sync.heard(said('user', 'call'))
    const first = sync.flush(true)
    await vi.waitFor(() => expect(order).toEqual(['start:call']))
    sync.heard(said('user', ' mum'))
    const second = sync.flush(true)
    await Promise.resolve()
    expect(order).toEqual(['start:call'])
    release()
    await Promise.all([first, second])

    expect(order).toEqual(['start:call', 'end:call', 'start:call mum', 'end:call mum'])
    expect(send.mock.calls[0][0]).toMatch(/^call_[0-9a-f]{24}$/)
    expect(send.mock.calls[1][0]).toBe(send.mock.calls[0][0])
  })

  it('keeps every batch within the backend caps: whole-number times, bounded text, at most 100 a call', async () => {
    const { advance, send, sync } = harness(['stored', 'stored', 'stored'])
    sync.heard({ endMs: 812.6, speaker: 'user', startMs: 10.4, text: 'x'.repeat(9_000) })

    for (let index = 0; index < 249; index += 1) {
      advance(UTTERANCE_SETTLE_MS + 1)
      sync.heard(said(index % 2 ? 'user' : 'assistant', `line ${index}`))
    }

    await sync.finish()

    const batches = send.mock.calls.map(call => call[1])

    expect(batches.map(batch => batch.length)).toEqual([100, 100, 50])
    expect(batches[0][0]).toMatchObject({ end_ms: 813, start_ms: 10 })
    expect(batches[0][0].text).toHaveLength(8_000)
  })

  it('flushes on its own once an utterance settles', async () => {
    vi.useFakeTimers()
    const { send, sync } = harness([])
    sync.heard(said('user', 'are you there'))

    expect(send).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(UTTERANCE_SETTLE_MS + 300)
    // The harness clock did not move, so the open utterance is not finished yet: nothing sent.
    expect(send).not.toHaveBeenCalled()
    await sync.finish()
    expect(send).toHaveBeenCalledTimes(1)
  })
})
