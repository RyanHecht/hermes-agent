import type { VoiceUtteranceWire } from '@hermes/shared'
import { act, cleanup, renderHook } from '@testing-library/react'
import type * as Nanostores from 'nanostores'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TranscriptVerdict } from '@/lib/voice-live-transcript'
import { $ensureChatSession, $voiceCalls, resetVoiceTimelineForTests } from '@/store/voice-timeline'

import { useComposerVoice } from './use-composer-voice'
import type * as LiveConversation from './use-voice-live-conversation'

const mocks = vi.hoisted(() => ({
  clearDraft: vi.fn(),
  gateway: null as null | { request: () => Promise<unknown> },
  recordTranscript: null as null | ((callId: string, utterances: VoiceUtteranceWire[]) => Promise<TranscriptVerdict>),
  requestForOwnedSession: vi.fn(async () => ({ stored: true, written: 1 }) as unknown),
  conversationSubmits: [] as Array<(text: string) => Promise<void>>,
  onSubmit: vi.fn(async () => true),
  resetBrowseState: vi.fn(),
  triggerHaptic: vi.fn()
}))

vi.mock('@nanostores/react', () => ({
  useStore: (store: unknown) => store
}))

vi.mock('nanostores', async () => {
  const actual = await vi.importActual<typeof Nanostores>('nanostores')

  const isStore = (dep: unknown) => typeof (dep as { listen?: unknown } | null)?.listen === 'function'

  // The stores mocked below are plain values, which a real `computed` cannot listen to: those
  // derive to their function. Real stores loaded along the way keep the real `computed`.
  return {
    ...actual,
    computed: (deps: unknown, fn: unknown) =>
      [deps].flat().every(isStore) ? actual.computed(deps as never, fn as never) : fn
  }
})

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: {
      assistant: { thread: { readAloudFailed: '' } },
      notifications: { voice: { sayStopToEnd: () => '' } },
      settings: { config: { autosaveFailed: '' } }
    }
  })
}))

vi.mock('@/lib/haptics', () => ({
  triggerHaptic: mocks.triggerHaptic
}))

vi.mock('@/lib/spoken-reply', () => ({
  adoptSpokenReplySession: vi.fn(),
  markAssistantIdSpoken: vi.fn(),
  resolveSpokenReply: vi.fn(() => null)
}))

vi.mock('@/lib/tts-lease', () => ({
  CONVERSATION_LEASE: 'conversation',
  READ_ALOUD_LEASE: 'read-aloud',
  syncTtsLease: vi.fn(async () => undefined)
}))

vi.mock('@/lib/wake-indicator', () => ({
  clearWakeIndicator: vi.fn(),
  syncWakeIndicatorWithVoice: vi.fn(() => false)
}))

vi.mock('@/store/composer', () => ({
  $voiceConversationStartRequest: { get: () => null },
  takeVoiceConversationStart: vi.fn(() => false)
}))

vi.mock('@/store/composer-input-history', () => ({
  resetBrowseState: mocks.resetBrowseState
}))

vi.mock('@/store/gateway', () => ({
  $gateway: { get: () => mocks.gateway }
}))

vi.mock('@/store/session-states', () => ({
  requestForOwnedSession: mocks.requestForOwnedSession
}))

vi.mock('@/store/notifications', () => ({
  notify: vi.fn(),
  notifyError: vi.fn()
}))

vi.mock('@/store/voice-prefs', () => ({
  $autoSpeakReplies: { get: () => false },
  $voiceStopPhrase: { get: () => null },
  setAutoSpeakReplies: vi.fn(async () => undefined)
}))

vi.mock('@/store/wake-word', () => ({
  resumeWakeAfterVoice: vi.fn(async () => undefined)
}))

vi.mock('../focus', () => ({
  onComposerDictationRequest: vi.fn(() => () => undefined),
  onComposerVoiceToggleRequest: vi.fn(() => () => undefined)
}))

vi.mock('../scope', () => ({
  useComposerScope: () => ({ $messages: { get: () => [] } }),
  useComposerSurfaceId: () => null
}))

vi.mock('./use-auto-speak-replies', () => ({
  useAutoSpeakReplies: vi.fn()
}))

vi.mock('./use-voice-conversation', () => ({
  useVoiceConversation: ({ onSubmit }: { onSubmit: (text: string) => Promise<void> }) => {
    mocks.conversationSubmits.push(onSubmit)

    return {
      end: vi.fn(async () => undefined),
      levelStore: { get: () => 0, listen: () => () => {}, set: () => {} },
      muted: false,
      start: vi.fn(async () => undefined),
      status: 'idle',
      stopTurn: vi.fn(),
      toggleMute: vi.fn()
    }
  }
}))

vi.mock('./use-voice-live-conversation', async importActual => {
  const actual = await importActual<typeof LiveConversation>()

  return {
    ...actual,
    useVoiceLiveConversation: (options: Parameters<typeof actual.useVoiceLiveConversation>[0]) => {
      mocks.recordTranscript = options.recordTranscript ?? null

      return actual.useVoiceLiveConversation(options)
    }
  }
})

vi.mock('./use-voice-recorder', () => ({
  useVoiceRecorder: () => ({
    dictate: vi.fn(),
    voiceActivityState: {
      elapsedSeconds: 0,
      levelStore: { get: () => 0, listen: () => () => {}, set: () => {} },
      status: 'idle'
    },
    voiceStatus: 'idle'
  })
}))

describe('useComposerVoice voice submission', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    mocks.conversationSubmits.length = 0
  })

  it('uses live busy state when a retained voice callback submits after barge-in', async () => {
    const hook = renderHook(
      ({ busy }) =>
        useComposerVoice({
          busy,
          clearDraft: mocks.clearDraft,
          disabled: false,
          focusInput: vi.fn(),
          insertText: vi.fn(),
          maxRecordingSeconds: 60,
          onSubmit: mocks.onSubmit,
          onTranscribeAudio: vi.fn(async () => ''),
          sessionId: 'session-1',
          target: 'tile:test'
        }),
      { initialProps: { busy: true } }
    )

    const retainedSubmit = mocks.conversationSubmits[0]

    hook.rerender({ busy: false })
    await act(async () => retainedSubmit('change direction'))

    expect(mocks.onSubmit).toHaveBeenCalledWith('change direction', { voiceTurn: true })
    expect(mocks.clearDraft).toHaveBeenCalledTimes(1)
    expect(mocks.resetBrowseState).toHaveBeenCalledWith('session-1')
    expect(mocks.triggerHaptic).toHaveBeenCalledWith('submit')

    hook.rerender({ busy: true })
    await act(async () => retainedSubmit('do not double-submit'))

    expect(mocks.onSubmit).toHaveBeenCalledTimes(1)
    expect(mocks.clearDraft).toHaveBeenCalledTimes(1)
  })
})

describe('useComposerVoice live call record', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
    mocks.gateway = null
    resetVoiceTimelineForTests()
  })

  const utterances: VoiceUtteranceWire[] = [{ id: 'u1', seq: 1, speaker: 'user', text: 'hello' }]

  function mount(sessionId: null | string, ensureSession?: () => Promise<null | string>) {
    $ensureChatSession.set(ensureSession ?? null)

    return renderHook(
      ({ sessionId }) =>
        useComposerVoice({
          busy: false,
          clearDraft: mocks.clearDraft,
          disabled: false,
          focusInput: vi.fn(),
          insertText: vi.fn(),
          maxRecordingSeconds: 60,
          onSubmit: mocks.onSubmit,
          onTranscribeAudio: vi.fn(async () => ''),
          sessionId,
          target: 'tile:test'
        }),
      { initialProps: { sessionId } }
    )
  }

  it('waits while the chat has no session yet', async () => {
    mocks.gateway = { request: vi.fn() }
    mount(null)

    await expect(mocks.recordTranscript?.('sess_live_1', utterances)).resolves.toBe('deferred')
    expect(mocks.requestForOwnedSession).not.toHaveBeenCalled()
  })

  it("routes the call's utterances to the session's owner and keeps a call in the chat it started in", async () => {
    mocks.gateway = { request: vi.fn() }
    const hook = mount('runtime-1')

    await expect(mocks.recordTranscript?.('sess_live_1', utterances)).resolves.toBe('stored')
    expect(mocks.requestForOwnedSession).toHaveBeenLastCalledWith(
      'runtime-1',
      expect.any(Function),
      'voice.transcript.record',
      {
        call_id: 'sess_live_1',
        session_id: 'runtime-1',
        surface: 'voice-live',
        utterances
      }
    )

    hook.rerender({ sessionId: 'runtime-2' })
    await mocks.recordTranscript?.('sess_live_1', utterances)
    expect(mocks.requestForOwnedSession).toHaveBeenLastCalledWith(
      'runtime-1',
      expect.any(Function),
      'voice.transcript.record',
      expect.objectContaining({ session_id: 'runtime-1' })
    )

    await mocks.recordTranscript?.('sess_live_2', utterances)
    expect(mocks.requestForOwnedSession).toHaveBeenLastCalledWith(
      'runtime-2',
      expect.any(Function),
      'voice.transcript.record',
      expect.objectContaining({ session_id: 'runtime-2' })
    )
  })

  it("creates a new chat's session for a call's first words, records there, and shows them at once", async () => {
    mocks.gateway = { request: vi.fn() }
    const ensure = vi.fn(async () => 'runtime-new')
    mount(null, ensure)

    await expect(mocks.recordTranscript?.('sess_live_1', utterances)).resolves.toBe('stored')
    expect(ensure).toHaveBeenCalledTimes(1)
    expect(mocks.requestForOwnedSession).toHaveBeenLastCalledWith(
      'runtime-new',
      expect.any(Function),
      'voice.transcript.record',
      expect.objectContaining({ session_id: 'runtime-new' })
    )
    expect($voiceCalls.get()['runtime-new']?.[0]?.utterances.map(line => line.text)).toEqual(['hello'])

    // The call stays pinned to that chat: no second session for its later words.
    await mocks.recordTranscript?.('sess_live_1', utterances)
    expect(ensure).toHaveBeenCalledTimes(1)
  })

  it('still waits when no session can be made', async () => {
    mocks.gateway = { request: vi.fn() }
    mount(null, async () => null)

    await expect(mocks.recordTranscript?.('sess_live_1', utterances)).resolves.toBe('deferred')
    expect(mocks.requestForOwnedSession).not.toHaveBeenCalled()
  })

  it('stops when the profile keeps no voice record', async () => {
    mocks.gateway = { request: vi.fn() }
    mocks.requestForOwnedSession.mockResolvedValueOnce({ stored: false, written: 0 })
    mount('runtime-1')

    await expect(mocks.recordTranscript?.('sess_live_1', utterances)).resolves.toBe('off')
  })
})
