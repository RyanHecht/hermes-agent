// @vitest-environment jsdom
import { JSON_RPC_METHOD_NOT_FOUND, JsonRpcGatewayError, type VoiceUtteranceWire } from '@hermes/shared'
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { LiveTranscriptFragment, VoiceLiveHandlers } from '@/lib/voice-live'
import type { TranscriptVerdict } from '@/lib/voice-live-transcript'
import { $notifications, clearNotifications } from '@/store/notifications'

import { useVoiceLiveConversation } from './use-voice-live-conversation'

// The whole call is recorded, not only its delegations: what the voice answered itself, the
// utterance a delegation came from, and whatever is still being said when the call ends.

const transport = vi.hoisted(() => ({ sessions: [] as Array<{ handlers: VoiceLiveHandlers }> }))

vi.mock('@/lib/voice-live', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>

  return {
    ...actual,
    VoiceLiveSession: class {
      handlers: VoiceLiveHandlers
      sessionId = 'sess_live_1'
      close = vi.fn()
      instruct = vi.fn()
      setMuted = vi.fn()
      think = vi.fn()
      speak = vi.fn(async () => ({ status: 'confirmed' }))

      constructor(handlers: VoiceLiveHandlers) {
        this.handlers = handlers
        transport.sessions.push(this)
      }

      async start(): Promise<void> {}
    }
  }
})

const fragment = (speaker: 'assistant' | 'user', text: string): LiveTranscriptFragment => ({
  endMs: 0,
  speaker,
  startMs: 0,
  text
})

function mount(recordTranscript?: (callId: string, utterances: VoiceUtteranceWire[]) => Promise<TranscriptVerdict>) {
  return renderHook(() =>
    useVoiceLiveConversation({
      busy: false,
      consumePendingResponse: vi.fn(),
      enabled: true,
      onSubmit: vi.fn(async () => undefined),
      recordTranscript,
      seedHistory: () => [],
      turnReply: () => null,
      userRowCount: () => 0
    })
  )
}

async function heard(speaker: 'assistant' | 'user', text: string) {
  act(() => transport.sessions.at(-1)?.handlers.onTranscript?.(fragment(speaker, text)))
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  transport.sessions.length = 0
})

afterEach(() => {
  cleanup()
  clearNotifications()
  $notifications.set([])
  vi.useRealTimers()
})

describe('GPT-Live call record', () => {
  it('records the turns the voice answered itself, marks the delegated one, and flushes the rest at the end', async () => {
    const stored = new Map<string, VoiceUtteranceWire>()
    const calls: string[] = []

    const recordTranscript = vi.fn(async (callId: string, utterances: VoiceUtteranceWire[]) => {
      calls.push(callId)
      utterances.forEach(item => stored.set(item.id, item))

      return 'stored' as const
    })

    const hook = mount(recordTranscript)
    await act(async () => hook.result.current.start())

    await heard('user', 'hi there')
    await heard('assistant', 'Hello! What can I do?')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })

    // Finished utterances go out on their own, before any delegation.
    expect([...stored.values()].map(item => item.text)).toEqual(['hi there', 'Hello! What can I do?'])

    await heard('user', 'check the build')
    act(() => transport.sessions.at(-1)?.handlers.onDelegation('del_1', [fragment('user', 'check the build')]))
    await heard('assistant', 'Checking now')
    await act(async () => hook.result.current.end())

    expect([...stored.values()].map(({ delegation_id, speaker, text }) => ({ delegation_id, speaker, text }))).toEqual([
      { delegation_id: undefined, speaker: 'user', text: 'hi there' },
      { delegation_id: undefined, speaker: 'assistant', text: 'Hello! What can I do?' },
      { delegation_id: 'del_1', speaker: 'user', text: 'check the build' },
      // Still being spoken when the call ended: sent by the final flush.
      { delegation_id: undefined, speaker: 'assistant', text: 'Checking now' }
    ])
    expect(new Set(calls)).toEqual(new Set(['sess_live_1']))
  })

  it('records nothing when the composer gives it nowhere to go', async () => {
    const hook = mount()
    await act(async () => hook.result.current.start())

    await heard('user', 'hello')
    await act(async () => hook.result.current.end())

    expect(transport.sessions).toHaveLength(1)
  })

  it('says in the call UI, while the call runs, that its words are not being saved, and clears it once they are', async () => {
    const outcomes: Array<Error | TranscriptVerdict> = [new Error('Hermes gateway connection closed'), 'stored']

    const recordTranscript = vi.fn(async () => {
      const next = outcomes.shift() ?? 'stored'

      if (next instanceof Error) {
        throw next
      }

      return next
    })

    const hook = mount(recordTranscript)
    await act(async () => hook.result.current.start())
    await heard('user', 'this matters')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })

    const warning = $notifications.get().find(item => item.id === 'voice-live-transcript')
    expect(warning).toMatchObject({ kind: 'warning', persistent: true, title: 'Call transcript not being saved' })
    expect(warning?.message).toContain('Hermes gateway connection closed')

    // The retry gets through: the warning goes away on its own.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(recordTranscript).toHaveBeenCalledTimes(2)
    expect($notifications.get().some(item => item.id === 'voice-live-transcript')).toBe(false)
    await act(async () => hook.result.current.end())
  })

  it('a backend that cannot keep the call says so at once instead of stopping silently', async () => {
    const recordTranscript = vi.fn(async () => {
      throw new JsonRpcGatewayError('Method not found', { code: JSON_RPC_METHOD_NOT_FOUND })
    })

    const hook = mount(recordTranscript)
    await act(async () => hook.result.current.start())
    await heard('user', 'hello')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })

    expect($notifications.get().find(item => item.id === 'voice-live-transcript')?.message).toMatch(
      /cannot keep call transcripts/
    )
    await act(async () => hook.result.current.end())
    expect(recordTranscript).toHaveBeenCalledTimes(1)
  })
})
