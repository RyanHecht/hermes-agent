import type { VoiceUtteranceWire } from '@hermes/shared'

import type { LiveTranscriptFragment } from '@/lib/voice-live'

/**
 * The whole GPT-Live call, as utterances the backend keeps beside the session
 * (`voice.transcript.record`, `gateway/session_voice_transcript.py`).
 *
 * Only delegations become chat turns; the voice answers much of a call itself.
 * This turns the transcript deltas into utterances, both speakers, and marks
 * the ones Hermes was involved in: the user utterance a delegation came from,
 * and the assistant utterance that spoke its result. The backend upserts by
 * (call, utterance id), so anything may be sent again: an utterance still being
 * spoken goes out on a final flush and again, longer, once it finishes.
 *
 * Utterances are per speaker, not strictly alternating: full duplex lets the
 * voice backchannel while the user talks, and that must not cut the user's
 * sentence in two. A speaker's utterance ends after `settleMs` of quiet from
 * that speaker.
 */

/** Quiet from one speaker that ends their utterance (the stop-word check uses the same). */
export const UTTERANCE_SETTLE_MS = 1_500
/** The backend's cap on one utterance (`VoiceUtteranceWire.text`); a longer monologue keeps its start. */
const MAX_UTTERANCE_CHARS = 8_000
/** The backend's cap is 200 utterances a call; a deferred call's final flush can hold more. */
const BATCH_SIZE = 100
/** How long after a result is handed to the voice its next words count as relaying it. */
const RELAY_WINDOW_MS = 60_000

interface Utterance {
  wire: VoiceUtteranceWire
  /** When its first words arrived (ms, this clock): sent as `ago_ms`, so the owner places it in time. */
  startedAt: number
  lastAt: number
  dirty: boolean
}

export class LiveCallTranscript {
  private readonly utterances: Utterance[] = []
  private readonly open: Partial<Record<'assistant' | 'user', Utterance>> = {}
  private seq = 0
  private relay: null | { delegationId: string; until: number } = null

  constructor(private readonly settleMs = UTTERANCE_SETTLE_MS) {}

  /** One transcript delta, at `now` (ms). */
  add(fragment: LiveTranscriptFragment, now: number): void {
    if (!fragment.text) {
      return
    }

    let utterance = this.open[fragment.speaker]

    if (!utterance || now - utterance.lastAt > this.settleMs) {
      this.seq += 1
      utterance = {
        dirty: true,
        lastAt: now,
        startedAt: now,
        wire: {
          id: `${fragment.speaker === 'user' ? 'u' : 'a'}${this.seq}`,
          seq: this.seq,
          speaker: fragment.speaker,
          text: ''
        }
      }

      if (fragment.startMs > 0) {
        utterance.wire.start_ms = Math.round(fragment.startMs)
      }

      this.open[fragment.speaker] = utterance
      this.utterances.push(utterance)
    }

    utterance.wire.text += fragment.text
    utterance.lastAt = now
    utterance.dirty = true

    if (fragment.endMs > 0) {
      utterance.wire.end_ms = Math.round(fragment.endMs)
    }

    if (fragment.speaker === 'assistant' && this.relay && now <= this.relay.until && !utterance.wire.delegation_id) {
      utterance.wire.delegation_id = this.relay.delegationId
      this.relay = null
    }
  }

  /** A delegation came from what the user last said. */
  markDelegation(delegationId: string): void {
    const utterance = this.utterances.findLast(item => item.wire.speaker === 'user')

    if (utterance && !utterance.wire.delegation_id) {
      utterance.wire.delegation_id = delegationId
      utterance.dirty = true
    }
  }

  /** Hermes's result for `delegationId` is being handed to the voice: what it says next relays it. */
  markRelay(delegationId: string, now: number): void {
    this.relay = { delegationId, until: now + RELAY_WINDOW_MS }
  }

  /**
   * The utterances to send now, marked sent: every finished one with unsent
   * changes, and with `all` also those still being spoken (a final flush).
   * A failed send hands them back with `restore`.
   */
  take(now: number, all = false): VoiceUtteranceWire[] {
    const out: VoiceUtteranceWire[] = []

    for (const utterance of this.utterances) {
      const finished = now - utterance.lastAt > this.settleMs

      if (utterance.dirty && utterance.wire.text.trim() && (all || finished)) {
        utterance.dirty = false
        out.push({
          ...utterance.wire,
          ago_ms: Math.max(0, Math.round(now - utterance.startedAt)),
          text: utterance.wire.text.trim().slice(0, MAX_UTTERANCE_CHARS)
        })
      }
    }

    return out
  }

  restore(sent: VoiceUtteranceWire[]): void {
    const ids = new Set(sent.map(item => item.id))

    for (const utterance of this.utterances) {
      if (ids.has(utterance.wire.id)) {
        utterance.dirty = true
      }
    }
  }

  /** Something is waiting to go out (now or once it settles). */
  get pending(): boolean {
    return this.utterances.some(utterance => utterance.dirty && utterance.wire.text.trim())
  }
}

/** What the backend did with a batch: kept it, keeps no voice record (`voice.store_live_transcript: false`),
 *  or nothing to attach it to yet (a new chat before its first delegation created the session). */
export type TranscriptVerdict = 'deferred' | 'off' | 'stored'

/** `crypto.randomUUID` exists only in secure contexts; `getRandomValues` in every one. */
function localCallId(): string {
  return `call_${Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** Consecutive failed sends after which a call stops trying (an older backend without the method). */
const MAX_SEND_FAILURES = 3
/** After the last delta, a little more than the settle time, so the utterance has finished. */
const FLUSH_DELAY_MS = UTTERANCE_SETTLE_MS + 250

/**
 * One call's transcript and its delivery. Sends run one at a time in order, so
 * an older text of an utterance never lands after a newer one. A deferred or
 * failed batch stays pending and goes with the next flush.
 */
export class LiveTranscriptSync {
  readonly transcript = new LiveCallTranscript()
  private chain: Promise<void> = Promise.resolve()
  private callId: null | string = null
  private stopped = false
  private failures = 0
  private timer: null | ReturnType<typeof setTimeout> = null

  constructor(
    /** The call's id once known (GPT-Live's session id); a random one is minted if it never is. */
    private readonly callIdOf: () => null | string,
    private readonly send: (callId: string, utterances: VoiceUtteranceWire[]) => Promise<TranscriptVerdict>,
    private readonly now: () => number = Date.now
  ) {}

  heard(fragment: LiveTranscriptFragment): void {
    this.transcript.add(fragment, this.now())
    this.schedule()
  }

  delegated(delegationId: string): void {
    this.transcript.markDelegation(delegationId)
    void this.flush(true)
  }

  relaying(delegationId: string): void {
    this.transcript.markRelay(delegationId, this.now())
  }

  /** Send what is ready; `all` includes what is still being spoken (call end, tab hidden). */
  flush(all = false): Promise<void> {
    this.chain = this.chain.then(() => this.sendNow(all))

    return this.chain
  }

  /** The call ended: send everything, then stop the timer. */
  finish(): Promise<void> {
    this.clearTimer()

    return this.flush(true)
  }

  private schedule(): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, FLUSH_DELAY_MS)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async sendNow(all: boolean): Promise<void> {
    if (this.stopped) {
      return
    }

    const items = this.transcript.take(this.now(), all)

    if (!items.length) {
      return
    }

    this.callId ??= this.callIdOf() ?? localCallId()

    for (let start = 0; start < items.length; start += BATCH_SIZE) {
      if (!(await this.sendBatch(this.callId, items.slice(start, start + BATCH_SIZE)))) {
        this.transcript.restore(items.slice(start + BATCH_SIZE))

        return
      }
    }
  }

  /** One batch; false when the rest should wait (deferred, failed, or the record is off). */
  private async sendBatch(callId: string, batch: VoiceUtteranceWire[]): Promise<boolean> {
    try {
      const verdict = await this.send(callId, batch)
      this.failures = 0

      if (verdict === 'off') {
        this.stop()
      } else if (verdict === 'deferred') {
        this.transcript.restore(batch)
      }

      return verdict === 'stored'
    } catch {
      this.transcript.restore(batch)
      this.failures += 1

      if (this.failures >= MAX_SEND_FAILURES) {
        this.stop()
      }

      return false
    }
  }

  private stop(): void {
    this.stopped = true
    this.clearTimer()
  }
}
