import type { VoiceTranscriptListedCall, VoiceTranscriptListResult, VoiceUtteranceWire } from '@hermes/shared'
import { atom } from 'nanostores'

import { isMissingRpcMethod } from '@/lib/gateway-rpc'
import { $gateway } from '@/store/gateway'
import { requestForOwnedSession } from '@/store/session-states'

/**
 * The recorded live voice calls of each open chat, for the thread to show
 * (`voice.transcript.list`, `gateway/session_voice_transcript.py`). Display
 * only: nothing here is a chat row, so `$messages`, the model context, reply
 * matching and GPT-Live's startup history never see it.
 *
 * The backend is authoritative; this is its cache, plus the lines of a call
 * still running in this window (the recorder hands each sent batch over), so
 * the thread shows them without a read per utterance.
 */

/** Calls per page (the backend's cap is 50). */
const PAGE_CALLS = 20
/** Pages read on open: older calls than that stay unread, which a long-lived chat can afford. */
const MAX_PAGES = 5

type CallsBySession = Readonly<Record<string, readonly VoiceTranscriptListedCall[]>>

export const $voiceCalls = atom<CallsBySession>({})
/** Calls the user opened or closed in this window, by call id. Unset: only the newest call is open. */
export const $voiceCallOpen = atom<Readonly<Record<string, boolean>>>({})

/** The main chat's "this chat's session, created now if it has none" (`usePublishEnsureChatSession`):
 *  a live call in a brand-new chat that never delegates still keeps its words. Null without the main
 *  window's wiring; a tile always has its session. */
export const $ensureChatSession = atom<null | (() => Promise<null | string>)>(null)

/** Gateways that answered they have no `voice.transcript.list` (an older owner): not asked again. */
let unsupported = new WeakSet<object>()
const generations = new Map<string, number>()

type Utterance = VoiceTranscriptListedCall['utterances'][number]

/** Server rows win; a line only this window has (sent, not yet read back) stays. */
function mergeCall(server: VoiceTranscriptListedCall, local?: VoiceTranscriptListedCall): VoiceTranscriptListedCall {
  if (!local) {
    return server
  }

  const known = new Set(server.utterances.map(utterance => utterance.id))
  const utterances = [...server.utterances, ...local.utterances.filter(utterance => !known.has(utterance.id))]

  return withBounds({ ...server, utterances })
}

function withBounds(call: VoiceTranscriptListedCall): VoiceTranscriptListedCall {
  const utterances = [...call.utterances].sort((a, b) => a.seq - b.seq)
  const times = utterances.map(utterance => utterance.spoken_at)

  return { ...call, began_at: Math.min(...times), ended_at: Math.max(...times), utterances }
}

function mergeCalls(
  server: readonly VoiceTranscriptListedCall[],
  local: readonly VoiceTranscriptListedCall[] = []
): VoiceTranscriptListedCall[] {
  const byId = new Map(local.map(call => [call.call_id, call]))
  const merged = server.map(call => mergeCall(call, byId.get(call.call_id)))
  const served = new Set(server.map(call => call.call_id))

  return [...merged, ...local.filter(call => !served.has(call.call_id))].sort((a, b) => a.began_at - b.began_at)
}

function setCalls(sessionId: string, calls: VoiceTranscriptListedCall[]) {
  $voiceCalls.set({ ...$voiceCalls.get(), [sessionId]: calls })
}

/**
 * Read `sessionId`'s calls (newest pages first) and replace the cache with them. Called wherever the
 * thread (re)loads a chat's history: on open and on the active transcript refresh. A failure keeps
 * what is shown; an older backend without the method is not asked again.
 */
export async function refreshVoiceTimeline(sessionId: null | string | undefined): Promise<void> {
  const gateway = $gateway.get()

  if (!sessionId || !gateway || unsupported.has(gateway)) {
    return
  }

  const generation = (generations.get(sessionId) ?? 0) + 1
  generations.set(sessionId, generation)
  const pages: VoiceTranscriptListedCall[][] = []
  let before: null | number = null

  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result: VoiceTranscriptListResult = await requestForOwnedSession<VoiceTranscriptListResult>(
        sessionId,
        gateway.request.bind(gateway),
        'voice.transcript.list',
        { limit: PAGE_CALLS, session_id: sessionId, ...(before === null ? {} : { before }) }
      )

      pages.unshift(result.calls)
      before = result.next_before

      if (before === null) {
        break
      }
    }
  } catch (error) {
    if (isMissingRpcMethod(error)) {
      unsupported.add(gateway)
    }

    return
  }

  // A newer read (or none needed) superseded this one while it was in flight.
  if (generations.get(sessionId) !== generation) {
    return
  }

  setCalls(sessionId, mergeCalls(pages.flat(), $voiceCalls.get()[sessionId]))
}

/**
 * A running call's lines the recorder just sent for `sessionId`: shown at once. `sentAt` (ms) is
 * when they were sent, against which each line's `ago_ms` places it.
 */
export function noteLiveUtterances(
  sessionId: string,
  callId: string,
  utterances: readonly VoiceUtteranceWire[],
  sentAt: number
): void {
  const lines: Utterance[] = utterances.map(utterance => ({
    id: utterance.id,
    seq: utterance.seq,
    speaker: utterance.speaker,
    spoken_at: (sentAt - (utterance.ago_ms ?? 0)) / 1000,
    text: utterance.text,
    ...(utterance.delegation_id ? { delegation_id: utterance.delegation_id } : {})
  }))

  if (!lines.length) {
    return
  }

  const calls = [...($voiceCalls.get()[sessionId] ?? [])]
  const index = calls.findIndex(call => call.call_id === callId)
  const current = index === -1 ? null : calls[index]
  // A re-sent line keeps where it was first placed, like the backend's `spoken_at`.
  const placed = new Map(current?.utterances.map(utterance => [utterance.id, utterance.spoken_at]))
  const updates = new Map(lines.map(line => [line.id, { ...line, spoken_at: placed.get(line.id) ?? line.spoken_at }]))

  const merged: Utterance[] = [
    ...(current?.utterances ?? []).map(utterance => {
      const update = updates.get(utterance.id)

      return update ? { ...update, delegation_id: update.delegation_id ?? utterance.delegation_id } : utterance
    }),
    ...[...updates.values()].filter(line => !placed.has(line.id))
  ]

  const call = withBounds({
    began_at: 0,
    call_id: callId,
    ended_at: 0,
    surface: 'voice-live',
    ...(current ?? {}),
    utterances: merged
  })

  if (index === -1) {
    calls.push(call)
  } else {
    calls[index] = call
  }

  setCalls(
    sessionId,
    calls.sort((a, b) => a.began_at - b.began_at)
  )
}

/** Whether a call's lines are shown: the user's choice in this window, else open for the newest. */
export function voiceCallOpen(open: Readonly<Record<string, boolean>>, callId: string, latest: boolean): boolean {
  return open[callId] ?? latest
}

export function setVoiceCallOpen(callId: string, value: boolean): void {
  $voiceCallOpen.set({ ...$voiceCallOpen.get(), [callId]: value })
}

/** Test seam: forget the cache and the capability verdict. */
export function resetVoiceTimelineForTests(): void {
  $voiceCalls.set({})
  $voiceCallOpen.set({})
  $ensureChatSession.set(null)
  generations.clear()
  unsupported = new WeakSet()
}
