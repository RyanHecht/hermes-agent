import { type OwnerScope, ownerScoped, profileScoped } from '@/api/client'
import { hermesApi } from '@/hermes'

/**
 * GPT-Live voice chat: the full-duplex voice frontend that DELEGATES to Hermes.
 *
 * `voice.voice_chat_mode: gpt-live` swaps the chained mic → STT → turn → TTS
 * loop for one OpenAI voice model (`gpt-live-1`) that listens and speaks at
 * the same time over WebRTC and has no tools of its own. Whenever the user
 * asks for real work it emits `session.delegation.created`; the desktop turns
 * that into an ordinary Hermes turn on the open session and streams the reply
 * back with `session.commentary.append`, which the voice paraphrases aloud.
 * Hermes keeps every capability — model choice, tools, memory, approvals.
 *
 * This module owns the transport only: session creation via the gateway
 * (the OpenAI key never reaches the renderer), the RTCPeerConnection, the
 * `oai-events` data channel, transcript accumulation and the command
 * surface the conversation hook drives. Vendor contract:
 * https://developers.openai.com/api/docs/guides/live-delegation
 */

export type VoiceChatMode = 'chained' | 'gpt-live'

export interface VoiceLiveStatus {
  mode: VoiceChatMode
  available: boolean
  reason: null | string
  model: string
  voice: string
}

export interface LiveHistoryMessage {
  type: 'message'
  role: 'assistant' | 'developer' | 'user'
  content: Array<{ type: 'input_text' | 'output_text'; text: string }>
}

interface LiveServerEvent {
  type: string
  event_id?: string
  client_event_id?: string
  delta?: string
  start_ms?: number
  end_ms?: number
  delegation?: { id: string; type: string; target: string }
  error?: { type?: string; code?: null | string; message?: string; client_event_id?: string }
  usage?: { seconds?: number }
  reason?: string
  session?: { id: string }
}

export interface LiveTranscriptFragment {
  speaker: 'assistant' | 'user'
  text: string
  startMs: number
  endMs: number
}

export interface VoiceLiveHandlers {
  /** GPT-Live asked the backend (Hermes) for help. `context` is the recent
   *  transcript window, newest last — the delegation itself carries no text. */
  onDelegation: (delegationId: string, context: LiveTranscriptFragment[]) => void
  /** Vendor-side error. `fatal` when the session is gone. */
  onError: (message: string, fatal: boolean) => void
  /** `session.closed` arrived (or the transport dropped without it). */
  onClosed: (reason: string, usageSeconds: null | number) => void
  /** Transcript deltas, for captions / live UI. */
  onTranscript?: (fragment: LiveTranscriptFragment) => void
  /** Assistant audio output level hint: the remote track is speaking. */
  onSpeakingChange?: (speaking: boolean) => void
}

/**
 * How a spoken result fared. `confirmed`: every chunk was acknowledged
 * (`session.commentary.appended`), so the voice has it in context. That is
 * injection, not playback; the vendor never confirms audio. `unconfirmed`:
 * sent on an open channel, but no acknowledgement came in time (the
 * session may be in standby, or its data channel may not carry acks); it is
 * not sent again, so the voice never says it twice. `failed`: it did not reach
 * the voice, and the caller must say so.
 */
export type CommentaryDelivery =
  | { status: 'confirmed' | 'unconfirmed' }
  | { status: 'failed'; reason: 'channel_unavailable' | 'closed' | 'incomplete' | 'rejected'; detail?: string }

type AppendOutcome = 'acked' | 'closed' | 'incomplete' | 'timeout' | { rejected: string }

const CLOSE_TIMEOUT_MS = 15_000
const ICE_GATHER_TIMEOUT_MS = 10_000
// Vendor cap: 500 tokens per append. ~4 chars/token, keep headroom.
const APPEND_CHAR_LIMIT = 1_400
// How much conversation the backend receives per delegation.
const CONTEXT_WINDOW_MS = 5 * 60_000
const CONTEXT_MAX_FRAGMENTS = 80
// Delivery of a spoken result (`deliver`). The acknowledgement normally follows
// within the length of the update on the session timeline; the timer does not
// run while the session is in standby, where the timeline (and the ack) waits.
const ACK_TIMEOUT_MS = 10_000
// How long a send waits for the data channel to be open before it gives up.
const CHANNEL_WAIT_MS = 10_000
const CHANNEL_POLL_MS = 100
// `context_injection_incomplete` or a refused send: this many tries per chunk,
// backing off from RETRY_BASE_MS.
const MAX_APPEND_ATTEMPTS = 4
const RETRY_BASE_MS = 400

export async function fetchVoiceLiveStatus(): Promise<null | VoiceLiveStatus> {
  try {
    const response = await hermesApi<{ ok: boolean } & VoiceLiveStatus>({
      ...profileScoped(),
      path: '/api/audio/voice-live/status'
    })

    if (!response?.ok) {
      return null
    }

    return {
      available: Boolean(response.available),
      mode: response.mode === 'gpt-live' ? 'gpt-live' : 'chained',
      model: response.model,
      reason: response.reason ?? null,
      voice: response.voice
    }
  } catch {
    // Older backend without the endpoint → chained.
    return null
  }
}

/** Split a reply into append-sized chunks on sentence boundaries. */
export function chunkForCommentary(text: string, limit = APPEND_CHAR_LIMIT): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()

  if (!clean) {
    return []
  }

  if (clean.length <= limit) {
    return [clean]
  }

  const chunks: string[] = []
  let current = ''

  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current)
        current = ''
      }

      for (let index = 0; index < sentence.length; index += limit) {
        chunks.push(sentence.slice(index, index + limit))
      }

      continue
    }

    const candidate = current ? `${current} ${sentence}` : sentence

    if (candidate.length > limit) {
      chunks.push(current)
      current = sentence
    } else {
      current = candidate
    }
  }

  if (current) {
    chunks.push(current)
  }

  return chunks
}

/** Seed history for a new Live session from the chat transcript (text turns only). */
export function toLiveHistory(
  turns: Array<{ role: 'assistant' | 'user'; text: string }>,
  maxMessages = 24,
  maxChars = 6_000
): LiveHistoryMessage[] {
  const out: LiveHistoryMessage[] = []
  let budget = maxChars

  for (const turn of [...turns].reverse()) {
    const text = turn.text.replace(/\s+/g, ' ').trim().slice(0, 1_200)

    if (!text) {
      continue
    }

    if (out.length >= maxMessages || budget - text.length < 0) {
      break
    }

    budget -= text.length
    out.unshift({
      content: [{ text, type: turn.role === 'assistant' ? 'output_text' : 'input_text' }],
      role: turn.role,
      type: 'message'
    })
  }

  return out
}

const delay = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

async function waitForIceGathering(connection: RTCPeerConnection): Promise<void> {
  if (connection.iceGatheringState === 'complete') {
    return
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      connection.removeEventListener('icegatheringstatechange', onState)
      // Trickle is fine: the vendor answers with the candidates it has.
      resolve()
    }, ICE_GATHER_TIMEOUT_MS)

    function onState() {
      if (connection.iceGatheringState !== 'complete') {
        return
      }

      window.clearTimeout(timeout)
      connection.removeEventListener('icegatheringstatechange', onState)
      resolve()
    }

    connection.addEventListener('icegatheringstatechange', onState)
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'failed') {
        window.clearTimeout(timeout)
        reject(new Error('WebRTC connection failed'))
      }
    })
  })
}

export class VoiceLiveSession {
  readonly audio: HTMLAudioElement
  /** Whose (connection, profile) this session dials; null → the active scope.
   *  A Bot chat runs its GPT-Live session on the Bot's own profile, so the
   *  voice configured there is the voice that answers. */
  private readonly owner: null | OwnerScope
  private readonly handlers: VoiceLiveHandlers
  private peer: null | RTCPeerConnection = null
  private events: null | RTCDataChannel = null
  private microphone: null | MediaStream = null
  private closeTimer: null | number = null
  private finalized = false
  /** `close()` was called: appends still pending get errors now, which is not a reason to resend. */
  private closing = false
  private started = false
  private eventCounter = 0
  private transcript: LiveTranscriptFragment[] = []
  private speakingProbe: null | number = null
  private analyser: null | AnalyserNode = null
  private audioContext: null | AudioContext = null
  private lastSpeaking = false
  /** Outgoing appends waiting for their acknowledgement, by event id. */
  private readonly pendingAppends = new Map<string, (outcome: AppendOutcome) => void>()
  /** `session.paused` (standby) until `session.resumed`. */
  private paused = false
  sessionId: null | string = null
  /** The delegation currently being answered by Hermes; late results for an
   *  older id are dropped by the conversation hook. */
  activeDelegationId: null | string = null

  constructor(handlers: VoiceLiveHandlers, owner: null | OwnerScope = null) {
    this.handlers = handlers
    this.owner = owner
    this.audio = new Audio()
    this.audio.autoplay = true
  }

  get connected(): boolean {
    return this.started && this.events?.readyState === 'open'
  }

  private nextEventId(prefix: string): string {
    this.eventCounter += 1

    return `${prefix}_${this.eventCounter}`
  }

  private send(event: Record<string, unknown>): boolean {
    if (!this.events || this.events.readyState !== 'open') {
      return false
    }

    try {
      this.events.send(JSON.stringify(event))
    } catch {
      // The channel closed between the check and the send (InvalidStateError).
      return false
    }

    return true
  }

  /** Resolves true once the data channel is open; false when the session ended or it stayed shut. */
  private async waitForChannel(): Promise<boolean> {
    const deadline = Date.now() + CHANNEL_WAIT_MS

    while (!this.finalized) {
      if (this.events?.readyState === 'open') {
        return true
      }

      if (Date.now() >= deadline) {
        return false
      }

      await delay(CHANNEL_POLL_MS)
    }

    return false
  }

  /** The vendor's verdict on one outgoing append: its ack, an error naming it, the session's end,
   *  or nothing within ACK_TIMEOUT_MS of unpaused session time. */
  private awaitAppend(eventId: string): Promise<AppendOutcome> {
    return new Promise(resolve => {
      let timer: null | number = null

      const arm = () => {
        timer = window.setTimeout(() => {
          if (this.paused && !this.finalized) {
            arm()
          } else {
            settle('timeout')
          }
        }, ACK_TIMEOUT_MS)
      }

      const settle = (outcome: AppendOutcome) => {
        if (timer !== null) {
          window.clearTimeout(timer)
          timer = null
        }

        this.pendingAppends.delete(eventId)
        resolve(outcome)
      }

      this.pendingAppends.set(eventId, settle)
      arm()
    })
  }

  /** One commentary chunk, re-sent while the vendor reports it incomplete or the channel refuses it. */
  private async deliverChunk(delegationId: null | string, chunk: string): Promise<CommentaryDelivery> {
    let failure: CommentaryDelivery = { reason: 'channel_unavailable', status: 'failed' }

    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        await delay(RETRY_BASE_MS * 2 ** (attempt - 1))
      }

      if (this.finalized || this.closing || !(await this.waitForChannel())) {
        return this.finalized || this.closing ? { reason: 'closed', status: 'failed' } : failure
      }

      const eventId = this.nextEventId('say')
      const outcome = this.awaitAppend(eventId)

      const sent = this.send({
        content: chunk,
        delegation_id: delegationId,
        event_id: eventId,
        type: 'session.commentary.append'
      })

      if (!sent) {
        this.pendingAppends.get(eventId)?.('closed')
        await outcome

        continue
      }

      const result = await outcome

      if (result === 'acked') {
        return { status: 'confirmed' }
      }

      if (result === 'timeout') {
        return { status: 'unconfirmed' }
      }

      if (result === 'closed') {
        return { reason: 'closed', status: 'failed' }
      }

      if (result === 'incomplete') {
        failure = { reason: 'incomplete', status: 'failed' }

        continue
      }

      return { detail: result.rejected, reason: 'rejected', status: 'failed' }
    }

    return this.finalized || this.closing ? { reason: 'closed', status: 'failed' } : failure
  }

  /** Recent conversation, oldest first, bounded by time and count. */
  contextWindow(): LiveTranscriptFragment[] {
    const last = this.transcript.at(-1)

    if (!last) {
      return []
    }

    const floor = last.endMs - CONTEXT_WINDOW_MS

    return this.transcript.filter(fragment => fragment.endMs >= floor).slice(-CONTEXT_MAX_FRAGMENTS)
  }

  async start(history: LiveHistoryMessage[]): Promise<void> {
    if (this.peer) {
      throw new Error('GPT-Live session already started')
    }

    // An insecure origin (a Webapp opened over plain HTTP from another machine) has no
    // mediaDevices. Fail before opening a peer, with the error the recorder's copy maps to
    // "microphone unsupported", instead of a TypeError on the missing API.
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new DOMException('Microphone capture is unavailable here', 'NotSupportedError')
    }

    const connection = new RTCPeerConnection()
    this.peer = connection

    connection.addEventListener('track', event => {
      const stream = new MediaStream([event.track])
      this.audio.srcObject = stream
      void this.audio.play().catch(() => undefined)
      this.armSpeakingProbe(stream)
    })
    connection.addEventListener('connectionstatechange', () => {
      if (connection.connectionState === 'failed' || connection.connectionState === 'disconnected') {
        this.finish('connection_lost', null)
      }
    })

    this.microphone = await navigator.mediaDevices.getUserMedia({
      audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: true }
    })

    for (const track of this.microphone.getAudioTracks()) {
      connection.addTrack(track, this.microphone)
    }

    // Register the data channel before the offer so its m-line is negotiated.
    const events = connection.createDataChannel('oai-events')
    this.events = events
    events.addEventListener('message', ({ data }) => this.handleEvent(String(data)))
    events.addEventListener('close', () => {
      if (!this.finalized) {
        this.finish('connection_lost', null)
      }
    })

    const offer = await connection.createOffer()
    await connection.setLocalDescription(offer)
    await waitForIceGathering(connection)

    const sdp = connection.localDescription?.sdp

    if (!sdp) {
      throw new Error('Missing local SDP offer')
    }

    const response = await hermesApi<{
      ok: boolean
      session?: { id: string }
      transport?: { sdp: string; type: string }
    }>({
      ...ownerScoped(this.owner ?? undefined),
      body: { history, sdp },
      method: 'POST',
      path: '/api/audio/voice-live/session',
      timeoutMs: 45_000
    })

    if (!response?.ok || !response.transport?.sdp) {
      throw new Error('GPT-Live session creation failed')
    }

    this.sessionId = response.session?.id ?? null
    await connection.setRemoteDescription({ sdp: response.transport.sdp, type: 'answer' })
  }

  private armSpeakingProbe(stream: MediaStream): void {
    try {
      const context = new AudioContext()
      const source = context.createMediaStreamSource(stream)
      const analyser = context.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser)
      this.audioContext = context
      this.analyser = analyser
      const buffer = new Uint8Array(analyser.frequencyBinCount)
      let quietFrames = 0

      this.speakingProbe = window.setInterval(() => {
        analyser.getByteTimeDomainData(buffer)
        let peak = 0

        for (const sample of buffer) {
          peak = Math.max(peak, Math.abs(sample - 128))
        }

        const loud = peak > 6
        quietFrames = loud ? 0 : quietFrames + 1
        const speaking = loud || quietFrames < 4

        if (speaking !== this.lastSpeaking) {
          this.lastSpeaking = speaking
          this.handlers.onSpeakingChange?.(speaking)
        }
      }, 100)
    } catch {
      // No analyser → no speaking indicator; the conversation still works.
    }
  }

  private handleEvent(raw: string): void {
    let event: LiveServerEvent

    try {
      event = JSON.parse(raw) as LiveServerEvent
    } catch {
      return
    }

    switch (event.type) {
      case 'session.started':
        this.started = true
        this.sessionId = event.session?.id ?? this.sessionId

        return

      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta': {
        const fragment: LiveTranscriptFragment = {
          endMs: event.end_ms ?? 0,
          speaker: event.type === 'session.input_transcript.delta' ? 'user' : 'assistant',
          startMs: event.start_ms ?? 0,
          text: event.delta ?? ''
        }

        this.transcript.push(fragment)

        if (this.transcript.length > 2_000) {
          this.transcript.splice(0, this.transcript.length - 1_500)
        }

        this.handlers.onTranscript?.(fragment)

        return
      }

      case 'session.delegation.created': {
        const id = event.delegation?.id

        if (id) {
          this.activeDelegationId = id
          this.handlers.onDelegation(id, this.contextWindow())
        }

        return
      }

      case 'error':
        this.handleError(event)

        return

      case 'session.closed':
        this.finish(event.reason ?? 'closed', event.usage?.seconds ?? null)

        return

      default:
        this.handleDeliveryEvent(event)

        return
    }
  }

  /** Acknowledgements and standby, which the result delivery (`speak`) waits on. */
  private handleDeliveryEvent(event: LiveServerEvent): void {
    if (event.type === 'session.commentary.appended') {
      this.pendingAppends.get(event.client_event_id ?? '')?.('acked')
    } else if (event.type === 'session.paused' || event.type === 'session.resumed') {
      this.paused = event.type === 'session.paused'
    }
  }

  private handleError(event: LiveServerEvent): void {
    const code = event.error?.code ?? ''
    const settle = this.pendingAppends.get(event.error?.client_event_id ?? event.client_event_id ?? '')

    // An error about a result we are delivering belongs to that delivery: it retries or
    // reports the failure itself, so no second toast here.
    if (settle) {
      settle(code === 'context_injection_incomplete' ? 'incomplete' : { rejected: event.error?.message ?? code })

      return
    }

    // Late appends after our own close are expected noise.
    if (code !== 'context_injection_incomplete') {
      this.handlers.onError(event.error?.message ?? 'GPT-Live error', false)
    }
  }

  /** Quiet progress for the live model ("Hermes is running the tests…"). */
  think(delegationId: null | string, content: string): void {
    const text = content.replace(/\s+/g, ' ').trim().slice(0, APPEND_CHAR_LIMIT)

    if (text) {
      this.send({
        content: text,
        delegation_id: delegationId,
        event_id: this.nextEventId('think'),
        type: 'session.thinking.append'
      })
    }
  }

  /**
   * A result the voice should say aloud (paraphrased), chunk by chunk in order. Each chunk waits
   * for an open data channel and for its acknowledgement; `context_injection_incomplete` and
   * refused sends are retried with backoff. Never resolves `confirmed` for text that did not
   * reach the voice: the caller reports a `failed` result instead of treating it as spoken.
   */
  async speak(delegationId: null | string, content: string): Promise<CommentaryDelivery> {
    let unconfirmed = false

    for (const chunk of chunkForCommentary(content)) {
      const result = await this.deliverChunk(delegationId, chunk)

      if (result.status === 'failed') {
        return result
      }

      unconfirmed ||= result.status === 'unconfirmed'
    }

    return { status: unconfirmed ? 'unconfirmed' : 'confirmed' }
  }

  /** Steer the live persona mid-conversation (session-wide). */
  instruct(content: string): void {
    const text = content.trim().slice(0, APPEND_CHAR_LIMIT)

    if (text) {
      this.send({
        content: text,
        delegation_id: null,
        event_id: this.nextEventId('instr'),
        type: 'session.instructions.append'
      })
    }
  }

  setMuted(muted: boolean): void {
    for (const track of this.microphone?.getAudioTracks() ?? []) {
      track.enabled = !muted
    }

    this.send({
      event_id: this.nextEventId(muted ? 'mute' : 'unmute'),
      type: muted ? 'session.input_audio.mute' : 'session.input_audio.unmute'
    })
  }

  /** Graceful close: ask for `session.closed`, tear down after it (or a timeout). */
  close(): void {
    if (this.finalized) {
      return
    }

    this.closing = true

    if (!this.send({ type: 'session.close' })) {
      this.finish('close_requested', null)

      return
    }

    this.closeTimer = window.setTimeout(() => this.finish('close_requested', null), CLOSE_TIMEOUT_MS)
  }

  private finish(reason: string, usageSeconds: null | number): void {
    if (this.finalized) {
      return
    }

    this.finalized = true

    for (const settle of [...this.pendingAppends.values()]) {
      settle('closed')
    }

    if (this.closeTimer) {
      window.clearTimeout(this.closeTimer)
      this.closeTimer = null
    }

    if (this.speakingProbe) {
      window.clearInterval(this.speakingProbe)
      this.speakingProbe = null
    }

    this.analyser?.disconnect()
    void this.audioContext?.close().catch(() => undefined)
    this.microphone?.getTracks().forEach(track => track.stop())
    this.events?.close()
    this.peer?.close()
    this.audio.srcObject = null
    this.audio.pause()
    this.handlers.onClosed(reason, usageSeconds)
  }
}
