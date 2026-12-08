import type { VoiceUtteranceWire } from '@hermes/shared'
import { atom, type WritableAtom } from 'nanostores'
import { useCallback, useEffect, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { sanitizeTextForSpeech } from '@/lib/speech-text'
import {
  type CommentaryDelivery,
  type LiveHistoryMessage,
  type LiveTranscriptFragment,
  VoiceLiveSession
} from '@/lib/voice-live'
import { type LiveTurnReply, nextTurnStep, spokenPart } from '@/lib/voice-live-reply'
import {
  LiveTranscriptSync,
  type TranscriptHealth,
  transcriptHealthMessage,
  type TranscriptVerdict
} from '@/lib/voice-live-transcript'
import { isVoiceStopCommand } from '@/lib/voice-stop-word'
import { dismissNotification, notify, notifyError } from '@/store/notifications'

import { useComposerScope } from '../scope'

import { micError } from './use-mic-recorder'
import type { ConversationStatus } from './use-voice-conversation'

/** After the voice was told a request ended without a result, a reply that still lands for it is
 *  spoken anyway until the next delegation or this long. */
const LATE_REPLY_MS = 5 * 60_000
/** A superseding delegation waits this long for the interrupted turn to stop before it submits. */
const INTERRUPT_WAIT_MS = 2_000
const TICK_MS = 200
/** One warning for the call's transcript at a time: a newer state replaces it, saving again clears it. */
const TRANSCRIPT_NOTICE_ID = 'voice-live-transcript'
/** Said by the voice when Hermes's answer could not be handed to it. */
export const UNDELIVERED_REPLY_NOTICE = "I couldn't deliver that result to the voice. It's in the chat."
/** Quiet after the last user transcript fragment before the utterance is judged
 *  as a whole ("stop" ends the chat; "stop the container" is a request). */
const UTTERANCE_SETTLE_MS = 1_500

/** One delegation's Hermes turn, from submit until its reply reached the voice. */
interface DelegationTurn {
  id: string
  /** User rows before the delegation's own row: its reply follows the next one (`liveTurnReply`). */
  userRowsBefore: number
  submittedAt: number
  /** Since when the gateway has shown no running turn; null while busy. */
  idleSince: null | number
  /** waiting: no reply yet; late: the voice was told none came, a late one is still spoken;
   *  delivering / done. */
  phase: 'delivering' | 'done' | 'late' | 'waiting'
  lateUntil: number
}

interface VoiceLiveConversationOptions {
  busy: boolean
  enabled: boolean
  onFatalError?: () => void
  /** Interrupt the in-flight Hermes turn (Stop-button seam). Fired when a new
   *  delegation supersedes one still running. */
  onInterrupt?: () => Promise<void> | void
  onStopWord?: () => void
  /** Submit a Hermes turn: `text` is the user's last words (the bubble and the
   *  persisted row), `voiceContext` the recent spoken exchange for the model. */
  onSubmit: (text: string, voiceContext: string) => Promise<void> | void
  /** User rows in the chat now (`countUserRows`), recorded when a delegation submits. */
  userRowCount: () => number
  /** The reply of the turn after `userRowsBefore` user rows (`liveTurnReply`). */
  turnReply: (userRowsBefore: number) => LiveTurnReply | null
  /** Mark the chat's latest reply as spoken (read-aloud must not repeat it). */
  consumePendingResponse: () => void
  /** Text turns to seed the live model with when the session opens. */
  seedHistory: () => LiveHistoryMessage[]
  /** Names of tools currently running in the turn (quiet progress for the voice). */
  activeToolLabel?: () => null | string
  beforeMicOpen?: () => Promise<void> | void
  /** Keep finished utterances of the call beside the session (`voice.transcript.record`): the
   *  turns the voice answered itself are in no chat row. Absent: nothing is recorded. */
  recordTranscript?: (callId: string, utterances: VoiceUtteranceWire[]) => Promise<TranscriptVerdict>
}

/** The call whose transcript is being recorded. */
interface CallTranscript {
  session: VoiceLiveSession
  sync: LiveTranscriptSync
}

/** What the voice says of a reply: the part before the screen marker, cleaned for speech. */
function speakableLiveReply(text: string): string {
  return sanitizeTextForSpeech(spokenPart(text))
}

/** Turn transcript fragments into the Hermes turn: `prompt` is what the user
 *  last said (the persisted user row), `context` the recent spoken exchange
 *  that rides the model input only (see speech/voice/live.py). */
export function delegationPrompt(context: LiveTranscriptFragment[]): { context: string; prompt: string } {
  const turns: Array<{ speaker: 'assistant' | 'user'; text: string }> = []

  for (const fragment of context) {
    const last = turns.at(-1)

    if (last && last.speaker === fragment.speaker) {
      last.text += fragment.text
    } else {
      turns.push({ speaker: fragment.speaker, text: fragment.text })
    }
  }

  const lastUser = [...turns].reverse().find(turn => turn.speaker === 'user')
  const prompt = (lastUser?.text ?? '').replace(/\s+/g, ' ').trim()

  const transcript = turns
    .map(turn => `${turn.speaker === 'user' ? 'User' : 'Voice assistant'}: ${turn.text.replace(/\s+/g, ' ').trim()}`)
    .filter(line => !line.endsWith(': '))
    .join('\n')

  return { context: transcript, prompt: prompt || transcript.slice(-400) }
}

/**
 * Body of the session-end toast. `connection_lost` and `closed` are our own
 * machine reasons (`lib/voice-live.ts`) and get i18n copy; so does a blank
 * reason, which has no wording of its own. Any other reason is server-sent and
 * unbounded, so it passes through verbatim (issue #111987 — no redaction claim
 * for vendor strings).
 */
export function liveEndedMessage(
  reason: string,
  usageSeconds: null | number,
  copy: { liveEndedClosed: string; liveEndedConnectionLost: string }
): string {
  let text = reason?.trim() ?? ''

  if (text === 'connection_lost') {
    text = copy.liveEndedConnectionLost
  } else if (text === 'closed' || !text) {
    text = copy.liveEndedClosed
  }

  return usageSeconds != null ? `${text} (${Math.round(usageSeconds)}s)` : text
}

/**
 * GPT-Live conversation engine — same public shape as `useVoiceConversation`
 * so the composer can mount either from `voice.voice_chat_mode`.
 *
 * Status mapping: `listening` = session up, voice idle; `speaking` = the
 * remote track is producing audio; `thinking` = a delegation is in flight in
 * Hermes. There is no `transcribing` phase: the voice model owns speech.
 */
export function useVoiceLiveConversation({
  busy,
  enabled,
  onFatalError,
  onInterrupt,
  onStopWord,
  onSubmit,
  userRowCount,
  turnReply,
  consumePendingResponse,
  seedHistory,
  activeToolLabel,
  beforeMicOpen,
  recordTranscript
}: VoiceLiveConversationOptions) {
  const { t } = useI18n()
  const voiceCopy = t.notifications.voice
  const [status, setStatus] = useState<ConversationStatus>('idle')
  const [muted, setMuted] = useState(false)
  // Level is a coarse speaking/quiet signal here, but it shares the composer's
  // level-store contract so the meter never lands in ChatBar's render path.
  // Lazily initialized inside the ref: useRef(atom(0)) would allocate and
  // discard an atom on every render of the composer.
  const levelStoreRef = useRef<WritableAtom<number> | null>(null)
  levelStoreRef.current ??= atom(0)

  const levelStore = levelStoreRef.current
  // Mirrors delegationRef for status renders.
  const [, setActiveDelegation] = useState<null | string>(null)
  // The turn being watched for its reply; bumping the key (re)starts the watch loop.
  const turnRef = useRef<DelegationTurn | null>(null)
  const [watchKey, setWatchKey] = useState(0)
  // The session the user ended themselves: a delivery it cuts short is not a failure to report.
  const endedByUserRef = useRef<null | VoiceLiveSession>(null)
  const sessionRef = useRef<null | VoiceLiveSession>(null)
  // The scope's session owner (a Bot's own connection + profile) picks the
  // GPT-Live backend and voice; a ref keeps the long-lived start closures
  // reading the current value.
  const { connectionId: ownerConnectionId, profile: ownerProfile } = useComposerScope()
  const ownerRef = useRef({ connectionId: ownerConnectionId, profile: ownerProfile })
  ownerRef.current = { connectionId: ownerConnectionId, profile: ownerProfile }
  // Bumped by every start/end so an in-flight start() that lost the race
  // (StrictMode double-effect, quick toggle) closes its session instead of
  // leaving a second billed one running.
  const startEpochRef = useRef(0)
  const startingRef = useRef(false)
  const enabledRef = useRef(enabled)
  const busyRef = useRef(busy)
  const speakingRef = useRef(false)
  const userUtteranceRef = useRef('')
  const utteranceTimerRef = useRef<null | number>(null)
  const delegationRef = useRef<null | string>(null)
  const lastToolLabelRef = useRef<null | string>(null)
  const wasEnabledRef = useRef(enabled)
  const transcriptRef = useRef<CallTranscript | null>(null)

  const latest = useRef({
    activeToolLabel,
    beforeMicOpen,
    onFatalError,
    onInterrupt,
    onStopWord,
    onSubmit,
    userRowCount,
    turnReply,
    consumePendingResponse,
    seedHistory,
    recordTranscript
  })

  latest.current = {
    activeToolLabel,
    beforeMicOpen,
    onFatalError,
    onInterrupt,
    onStopWord,
    onSubmit,
    userRowCount,
    turnReply,
    consumePendingResponse,
    seedHistory,
    recordTranscript
  }

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    enabledRef.current = enabled
  }, [enabled])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    busyRef.current = busy
  }, [busy])

  const setDelegation = useCallback((id: null | string) => {
    delegationRef.current = id
    setActiveDelegation(id)
  }, [])

  const refreshStatus = useCallback(() => {
    if (!sessionRef.current) {
      setStatus('idle')

      return
    }

    if (speakingRef.current) {
      setStatus('speaking')
    } else if (delegationRef.current) {
      setStatus('thinking')
    } else {
      setStatus('listening')
    }
  }, [])

  /** Whether the call's words are being kept, said in the call UI the moment it changes: a recorder
   *  that stops or keeps failing must never go quiet (a whole call was lost that way, 2026-12-08). */
  const showTranscriptHealth = useCallback(
    (health: TranscriptHealth) => {
      const message = transcriptHealthMessage(health, voiceCopy)

      if (message === null) {
        dismissNotification(TRANSCRIPT_NOTICE_ID)
      } else {
        notify({
          id: TRANSCRIPT_NOTICE_ID,
          kind: 'warning',
          message,
          persistent: true,
          title: voiceCopy.liveTranscriptNotSaved
        })
      }
    },
    [voiceCopy]
  )

  /** The call ended: what it still holds goes out, including words still being spoken. */
  const finishTranscript = useCallback((session: null | VoiceLiveSession) => {
    const call = transcriptRef.current

    if (call && call.session === session) {
      transcriptRef.current = null
      void call.sync.finish()
    }
  }, [])

  const end = useCallback(async () => {
    startEpochRef.current += 1
    startingRef.current = false

    if (utteranceTimerRef.current) {
      window.clearTimeout(utteranceTimerRef.current)
      utteranceTimerRef.current = null
    }

    userUtteranceRef.current = ''
    const session = sessionRef.current
    sessionRef.current = null
    endedByUserRef.current = session
    turnRef.current = null
    setDelegation(null)
    speakingRef.current = false
    session?.close()
    finishTranscript(session)
    setMuted(false)
    levelStore.set(0)
    setStatus('idle')
  }, [finishTranscript, levelStore, setDelegation])

  /** The user hears that Hermes's answer did not reach the voice: a toast always, and the voice
   *  says so while the session can still speak. */
  const reportUndelivered = useCallback(
    (session: VoiceLiveSession, delegationId: string, result: CommentaryDelivery) => {
      if (result.status !== 'failed' || (result.reason === 'closed' && endedByUserRef.current === session)) {
        return
      }

      notify({ kind: 'warning', message: voiceCopy.liveReplyUndelivered, title: voiceCopy.liveError })

      if (sessionRef.current === session && result.reason !== 'closed') {
        void session.speak(delegationId, UNDELIVERED_REPLY_NOTICE)
      }
    },
    [voiceCopy]
  )

  /** Hand a settled reply to the voice and wait for the vendor's word that it arrived. */
  const deliverReply = useCallback(
    async (session: VoiceLiveSession, turn: DelegationTurn, spoken: string) => {
      turn.phase = 'delivering'

      if (delegationRef.current === turn.id) {
        setDelegation(null)
        refreshStatus()
      }

      latest.current.consumePendingResponse()

      if (transcriptRef.current?.session === session) {
        transcriptRef.current.sync.relaying(turn.id)
      }

      let result: CommentaryDelivery

      try {
        result = await session.speak(turn.id, spoken)
      } catch (error) {
        result = { detail: String(error), reason: 'rejected', status: 'failed' }
      }

      turn.phase = 'done'

      if (turnRef.current === turn) {
        turnRef.current = null
      }

      reportUndelivered(session, turn.id, result)
    },
    [refreshStatus, reportUndelivered, setDelegation]
  )

  /** Submit a delegation as a Hermes turn once a superseded one has stopped, then watch it. */
  const submitDelegation = useCallback(
    async (session: VoiceLiveSession, delegationId: string, prompt: string, voiceContext: string) => {
      // Stop a running turn first (#150062): its busy state and its last bubble must not be read as
      // this delegation's. Bounded, so a stop that never resolves cannot hold the request back.
      if (busyRef.current) {
        try {
          await Promise.race([
            Promise.resolve(latest.current.onInterrupt?.()),
            new Promise(resolve => window.setTimeout(resolve, INTERRUPT_WAIT_MS))
          ])
        } catch {
          // The interrupt failed: submit anyway, the gateway applies its busy-input policy.
        }
      }

      if (sessionRef.current !== session || delegationRef.current !== delegationId) {
        return
      }

      const turn: DelegationTurn = {
        id: delegationId,
        idleSince: null,
        lateUntil: 0,
        phase: 'waiting',
        submittedAt: Date.now(),
        userRowsBefore: latest.current.userRowCount()
      }

      turnRef.current = turn
      setWatchKey(key => key + 1)

      try {
        await latest.current.onSubmit(prompt, voiceContext)
      } catch (error) {
        notifyError(error, voiceCopy.liveDelegationFailed)
        turn.phase = 'done'

        if (turnRef.current === turn) {
          turnRef.current = null
        }

        if (delegationRef.current === delegationId) {
          setDelegation(null)
          refreshStatus()
        }

        void session.speak(delegationId, 'Sorry, I could not reach Hermes for that request.')
      }
    },
    [refreshStatus, setDelegation, voiceCopy]
  )

  const start = useCallback(async () => {
    if (sessionRef.current || startingRef.current) {
      return
    }

    startingRef.current = true
    const epoch = ++startEpochRef.current

    try {
      await latest.current.beforeMicOpen?.()
    } catch {
      // A wake-pause failure must not block an explicit start.
    }

    if (!enabledRef.current || startEpochRef.current !== epoch) {
      startingRef.current = false

      return
    }

    const session = new VoiceLiveSession(
      {
        // The voice model answers a bare "stop" itself (it just goes quiet) and
        // never delegates it, so the spoken stop phrase is judged on the user
        // transcript once the utterance settles.
        onTranscript: fragment => {
          if (transcriptRef.current?.session === session) {
            transcriptRef.current.sync.heard(fragment)
          }

          if (fragment.speaker !== 'user') {
            return
          }

          userUtteranceRef.current += fragment.text

          if (utteranceTimerRef.current) {
            window.clearTimeout(utteranceTimerRef.current)
          }

          utteranceTimerRef.current = window.setTimeout(() => {
            utteranceTimerRef.current = null
            const utterance = userUtteranceRef.current
            userUtteranceRef.current = ''

            if (sessionRef.current === session && isVoiceStopCommand(utterance)) {
              void end()
              latest.current.onStopWord?.()
            }
          }, UTTERANCE_SETTLE_MS)
        },
        onClosed: (reason, usageSeconds) => {
          if (sessionRef.current !== session) {
            return
          }

          sessionRef.current = null
          finishTranscript(session)
          setDelegation(null)
          setStatus('idle')

          if (turnRef.current?.phase !== 'delivering') {
            turnRef.current = null
          }

          if (reason !== 'close_requested') {
            notify({
              kind: 'warning',
              message: liveEndedMessage(reason, usageSeconds, voiceCopy),
              title: voiceCopy.liveEnded
            })
            latest.current.onFatalError?.()
          }
        },
        onDelegation: (delegationId, context) => {
          if (sessionRef.current !== session) {
            return
          }

          const { context: voiceContext, prompt } = delegationPrompt(context)

          if (transcriptRef.current?.session === session) {
            transcriptRef.current.sync.delegated(delegationId)
          }

          // A spoken stop command ends the conversation instead of becoming a turn.
          if (prompt && isVoiceStopCommand(prompt)) {
            void end()
            latest.current.onStopWord?.()

            return
          }

          // A newer request supersedes the previous one: its reply, if it still comes, answers
          // something the user moved on from. A reply already being delivered finishes.
          if (turnRef.current && turnRef.current.phase !== 'delivering') {
            turnRef.current.phase = 'done'
          }

          turnRef.current = null
          setDelegation(delegationId)
          lastToolLabelRef.current = null
          latest.current.consumePendingResponse()
          refreshStatus()

          void submitDelegation(session, delegationId, prompt, voiceContext)
        },
        onError: (message, fatal) => {
          notify({ kind: fatal ? 'error' : 'warning', message, title: voiceCopy.liveError })
        },
        onSpeakingChange: speaking => {
          speakingRef.current = speaking
          levelStore.set(speaking ? 0.6 : 0)
          refreshStatus()
        }
      },
      ownerRef.current
    )

    sessionRef.current = session
    transcriptRef.current = latest.current.recordTranscript
      ? {
          session,
          sync: new LiveTranscriptSync(
            () => session.sessionId,
            (callId, utterances) => latest.current.recordTranscript?.(callId, utterances) ?? Promise.resolve('off'),
            Date.now,
            showTranscriptHealth
          )
        }
      : null
    startingRef.current = false
    setMuted(false)
    setStatus('thinking')

    try {
      await session.start(latest.current.seedHistory())

      if (sessionRef.current !== session || startEpochRef.current !== epoch) {
        session.close()

        return
      }

      refreshStatus()
    } catch (error) {
      if (sessionRef.current === session) {
        sessionRef.current = null
      }

      session.close()
      finishTranscript(session)

      if (startEpochRef.current !== epoch) {
        return
      }

      // Only a mic DOMException gets the recorder's copy: this catch also
      // takes non-mic start failures ('GPT-Live session already started',
      // 'Missing local SDP offer', API errors) — those keep their own message.
      notifyError(error instanceof DOMException ? micError(error, voiceCopy) : error, voiceCopy.couldNotStartSession)
      setStatus('idle')
      latest.current.onFatalError?.()
    }
  }, [end, finishTranscript, levelStore, refreshStatus, setDelegation, showTranscriptHealth, submitDelegation, voiceCopy])

  /** Quiet progress for the voice while Hermes runs a tool. */
  const reportProgress = useCallback((session: VoiceLiveSession, delegationId: string) => {
    const tool = latest.current.activeToolLabel?.() ?? null

    if (tool && tool !== lastToolLabelRef.current) {
      lastToolLabelRef.current = tool
      session.think(delegationId, `Hermes is working: ${tool}. Not done yet.`)
    }
  }, [])

  // Watch the delegation's turn until its final reply is in the chat, then hand it to the voice.
  // `busy` alone never ends a delegation (#151405): a multi-step turn and a new chat's id
  // assignment both look idle for a moment. Quiet tool progress goes out as thinking.
  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- turn-coordination refs (delegation turn), not atom mirrors
  useEffect(() => {
    const session = sessionRef.current
    const turn = turnRef.current

    if (!session || !turn) {
      return undefined
    }

    const tick = () => {
      if (sessionRef.current !== session || turnRef.current !== turn) {
        return
      }

      if (turn.phase !== 'waiting' && turn.phase !== 'late') {
        return
      }

      const now = Date.now()

      if (busyRef.current) {
        turn.idleSince = null
      } else {
        turn.idleSince ??= now
      }

      if (turn.phase === 'waiting') {
        reportProgress(session, turn.id)
      }

      const step = nextTurnStep(turn, latest.current.turnReply(turn.userRowsBefore), now, speakableLiveReply)

      if (step.kind === 'deliver') {
        void deliverReply(session, turn, step.text)
      } else if (step.kind === 'answerless') {
        // Tool-only, failed, or never seen running. Keep watching: a reply that still lands is spoken.
        session.think(
          turn.id,
          step.failed
            ? 'Hermes stopped on an error for that request; the details are in the chat.'
            : 'Hermes finished that request without a spoken result.'
        )
        turn.phase = 'late'
        turn.lateUntil = now + LATE_REPLY_MS

        if (delegationRef.current === turn.id) {
          setDelegation(null)
          refreshStatus()
        }
      } else if (step.kind === 'expire') {
        turn.phase = 'done'
        turnRef.current = null
      }
    }

    const timer = window.setInterval(tick, TICK_MS)
    tick()

    return () => window.clearInterval(timer)
  }, [deliverReply, refreshStatus, reportProgress, setDelegation, watchKey])

  const toggleMute = useCallback(() => {
    setMuted(value => {
      const next = !value
      sessionRef.current?.setMuted(next)

      return next
    })
  }, [])

  /** No explicit turn boundary in full duplex; a nudge tells the voice to answer now. */
  const stopTurn = useCallback(() => {
    sessionRef.current?.instruct('The user has finished speaking. Respond now to what they said.')
  }, [])

  // eslint-disable-next-line hermes-desktop/no-atom-mirrored-ref -- legitimate non-atom ref write (see eslint rule comment)
  useEffect(() => {
    if (enabled && !wasEnabledRef.current) {
      void start()
    }

    if (!enabled && wasEnabledRef.current) {
      void end()
    }

    wasEnabledRef.current = enabled
  }, [enabled, end, start])

  // A hidden tab may never come back (closed, discarded, the phone locked): what the call said so
  // far goes out now, including words still being spoken; they are sent again, whole, once finished.
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === 'hidden') {
        void transcriptRef.current?.sync.flush(true)
      }
    }

    const leave = () => void transcriptRef.current?.sync.flush(true)

    document.addEventListener('visibilitychange', flush)
    window.addEventListener('pagehide', leave)

    return () => {
      document.removeEventListener('visibilitychange', flush)
      window.removeEventListener('pagehide', leave)
    }
  }, [])

  useEffect(() => () => void end(), [end])

  return { end, levelStore, muted, start, status, stopTurn, toggleMute }
}
