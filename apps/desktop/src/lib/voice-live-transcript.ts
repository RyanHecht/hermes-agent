import {
  JSON_RPC_METHOD_NOT_FOUND,
  jsonRpcErrorReason,
  JsonRpcGatewayError,
  type VoiceUtteranceWire
} from '@hermes/shared'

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
    return this.unsent > 0
  }

  /** Utterances with words the backend has not kept yet. */
  get unsent(): number {
    return this.utterances.filter(utterance => utterance.dirty && utterance.wire.text.trim()).length
  }
}

/** What the backend did with a batch: kept it, keeps no voice record (`voice.store_live_transcript: false`),
 *  or nothing to attach it to yet (a new chat before its first delegation created the session). */
export type TranscriptVerdict = 'deferred' | 'off' | 'stored'

/**
 * Whether the call's words are reaching the backend, for the call UI. A recorder that cannot keep
 * the call must say so while the user can still act (keep the tab, end the call, write it down):
 * a silent stop cost a whole 20-minute call (2026-12-08, NOTES-voice-transcript-flush.md).
 *
 * - `saving`: every send so far was kept (or nothing was due yet).
 * - `waiting`: words have waited `WAITING_WARN_MS` for a session to attach to.
 * - `retrying`: the last send failed; the words are kept and go out on the next attempt.
 * - `stopped`: this call records nothing more. `unsupported`: the backend has no
 *   `voice.transcript.record`; `refused`: it refused `MAX_REFUSALS` sends in a row; `off`: the
 *   profile keeps no voice record; `unreachable` / `no_session`: the call ended and the words still
 *   could not be sent after `MAX_RETRIES_AFTER_END` more tries.
 */
export type TranscriptHealth =
  | { state: 'retrying'; reason: string; unsaved: number }
  | { state: 'saving' }
  | {
      state: 'stopped'
      reason?: string
      unsaved: number
      why: 'no_session' | 'off' | 'refused' | 'unreachable' | 'unsupported'
    }
  | { state: 'waiting'; unsaved: number }

/** `crypto.randomUUID` exists only in secure contexts; `getRandomValues` in every one. */
function localCallId(): string {
  return `call_${Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')}`
}

/** Refusals in a row (the backend answered with an error) after which a call stops trying. A send
 *  that got no answer (socket down, reconnecting, timeout) is not a refusal: it is retried. */
const MAX_REFUSALS = 3
/** After the call ended, tries left for words that are still unsent before the recorder gives up. */
const MAX_RETRIES_AFTER_END = 6
/** Delay before each retry of a failed or deferred send (the last one repeats). */
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000]
/** How long words may wait for a session before the call UI says they are not being saved. */
export const WAITING_WARN_MS = 10_000
/** After the last delta, a little more than the settle time, so the utterance has finished. */
const FLUSH_DELAY_MS = UTTERANCE_SETTLE_MS + 250

type SendOutcome = 'deferred' | 'failed' | 'off' | 'stored'

function errorText(error: unknown): string {
  const reason = jsonRpcErrorReason(error)

  if (typeof reason === 'string' && reason) {
    return reason
  }

  return error instanceof Error && error.message ? error.message : String(error)
}

/**
 * One call's transcript and its delivery. Sends run one at a time in order, so
 * an older text of an utterance never lands after a newer one. A deferred or
 * failed batch stays pending and is retried on a timer (also after the call
 * ended), so a gateway reconnect mid-call loses nothing. Every change in
 * whether the words are being kept is reported through `onHealth`.
 */
export class LiveTranscriptSync {
  readonly transcript = new LiveCallTranscript()
  private chain: Promise<void> = Promise.resolve()
  private callId: null | string = null
  private stopped = false
  private ended = false
  private refusals = 0
  private retries = 0
  private retriesAfterEnd = 0
  private waitingSince: null | number = null
  /** What the last failed send said, for the call UI. */
  private lastFailure: string | undefined
  private timer: null | ReturnType<typeof setTimeout> = null
  private retryTimer: null | ReturnType<typeof setTimeout> = null
  private health: TranscriptHealth = { state: 'saving' }

  constructor(
    /** The call's id once known (GPT-Live's session id); a random one is minted if it never is. */
    private readonly callIdOf: () => null | string,
    private readonly send: (callId: string, utterances: VoiceUtteranceWire[]) => Promise<TranscriptVerdict>,
    private readonly now: () => number = Date.now,
    private readonly onHealth: (health: TranscriptHealth) => void = () => {}
  ) {}

  get status(): TranscriptHealth {
    return this.health
  }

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
    this.chain = this.chain.then(() => this.sendNow(all || this.ended))

    return this.chain
  }

  /** The call ended: send everything. Unsent words keep being retried for a while after. */
  finish(): Promise<void> {
    this.ended = true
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

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer !== null) {
      return
    }

    const delay = RETRY_DELAYS_MS[Math.min(this.retries, RETRY_DELAYS_MS.length - 1)]
    this.retries += 1
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.flush(true)
    }, delay)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private report(health: TranscriptHealth): void {
    const same = JSON.stringify(health) === JSON.stringify(this.health)
    this.health = health

    if (!same) {
      this.onHealth(health)
    }
  }

  private stop(why: Extract<TranscriptHealth, { state: 'stopped' }>['why'], reason?: string): void {
    this.stopped = true
    this.clearTimer()

    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }

    this.report({ state: 'stopped', why, unsaved: this.transcript.unsent, ...(reason ? { reason } : {}) })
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
      const outcome = await this.sendBatch(this.callId, items.slice(start, start + BATCH_SIZE))

      if (outcome !== 'stored') {
        this.transcript.restore(items.slice(start + BATCH_SIZE))
        this.afterSetback(outcome)

        return
      }
    }

    this.retries = 0
    this.waitingSince = null
    this.report({ state: 'saving' })
  }

  /** A batch did not go in: retry later, and once the call is over, only so many times. */
  private afterSetback(outcome: Exclude<SendOutcome, 'stored'>): void {
    if (this.stopped || outcome === 'off') {
      return
    }

    if (this.ended && ++this.retriesAfterEnd > MAX_RETRIES_AFTER_END) {
      this.stop(outcome === 'deferred' ? 'no_session' : 'unreachable', this.lastFailure)

      return
    }

    this.scheduleRetry()
  }

  /** One batch: what became of it. */
  private async sendBatch(callId: string, batch: VoiceUtteranceWire[]): Promise<SendOutcome> {
    try {
      const verdict = await this.send(callId, batch)
      this.refusals = 0
      this.lastFailure = undefined

      if (verdict === 'off') {
        this.transcript.restore(batch)
        this.stop('off')
      } else if (verdict === 'deferred') {
        this.transcript.restore(batch)
        this.waitingSince ??= this.now()

        if (this.now() - this.waitingSince >= WAITING_WARN_MS) {
          this.report({ state: 'waiting', unsaved: this.transcript.unsent })
        }
      }

      return verdict
    } catch (error) {
      this.transcript.restore(batch)
      this.lastFailure = errorText(error)

      if (error instanceof JsonRpcGatewayError && error.code === JSON_RPC_METHOD_NOT_FOUND) {
        this.stop('unsupported', this.lastFailure)

        return 'failed'
      }

      // An answered error is the backend refusing these words; repeating it changes nothing for
      // long. No answer at all (socket down or reconnecting) is retried for the whole call.
      if (error instanceof JsonRpcGatewayError && ++this.refusals >= MAX_REFUSALS) {
        this.stop('refused', this.lastFailure)

        return 'failed'
      }

      this.report({ state: 'retrying', reason: this.lastFailure, unsaved: this.transcript.unsent })

      return 'failed'
    }
  }
}

/** The call UI's copy for transcript health (`notifications.voice` in the i18n catalog). */
export interface TranscriptHealthCopy {
  liveTranscriptLost: (unsaved: number, reason: string) => string
  liveTranscriptOff: string
  liveTranscriptRefused: (reason: string) => string
  liveTranscriptRetrying: (reason: string, unsaved: number) => string
  liveTranscriptUnsupported: string
  liveTranscriptWaiting: (unsaved: number) => string
}

/** What the call UI says about the transcript, or `null` when the words are being kept. */
export function transcriptHealthMessage(health: TranscriptHealth, copy: TranscriptHealthCopy): null | string {
  switch (health.state) {
    case 'saving':
      return null

    case 'waiting':
      return copy.liveTranscriptWaiting(health.unsaved)

    case 'retrying':
      return copy.liveTranscriptRetrying(health.reason, health.unsaved)

    case 'stopped':
      return {
        no_session: () => copy.liveTranscriptLost(health.unsaved, 'no session'),
        off: () => copy.liveTranscriptOff,
        refused: () => copy.liveTranscriptRefused(health.reason ?? 'refused'),
        unreachable: () => copy.liveTranscriptLost(health.unsaved, health.reason ?? 'no answer'),
        unsupported: () => copy.liveTranscriptUnsupported
      }[health.why]()
  }
}
