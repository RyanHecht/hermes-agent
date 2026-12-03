// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { en } from '@/i18n/en'
import type { ChatMessage } from '@/lib/chat-messages'
import type { CommentaryDelivery, LiveTranscriptFragment, VoiceLiveHandlers } from '@/lib/voice-live'
import { countUserRows, liveTurnReply } from '@/lib/voice-live-reply'
import { $notifications, clearNotifications } from '@/store/notifications'

import { UNDELIVERED_REPLY_NOTICE, useVoiceLiveConversation } from './use-voice-live-conversation'

// A delegation stays open until its turn's final answer is in the chat and has
// reached the voice (#151405); a superseded turn's idle gap or last bubble is
// never taken for the new delegation's (#150062); and a result that cannot be
// delivered is said out loud and shown, not dropped.

interface FakeSession {
  handlers: VoiceLiveHandlers
  spoken: string[]
  thoughts: string[]
}

const transport = vi.hoisted(() => ({
  hold: false,
  pending: [] as Array<(result: CommentaryDelivery) => void>,
  result: { status: 'confirmed' } as CommentaryDelivery,
  sessions: [] as FakeSession[]
}))

vi.mock('@/lib/voice-live', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>

  return {
    ...actual,
    VoiceLiveSession: class {
      handlers: VoiceLiveHandlers
      spoken: string[] = []
      thoughts: string[] = []
      close = vi.fn()
      instruct = vi.fn()
      setMuted = vi.fn()

      constructor(handlers: VoiceLiveHandlers) {
        this.handlers = handlers
        transport.sessions.push(this)
      }

      async start(): Promise<void> {}

      think(_delegationId: null | string, text: string) {
        this.thoughts.push(text)
      }

      speak(_delegationId: null | string, text: string): Promise<CommentaryDelivery> {
        this.spoken.push(text)

        if (transport.hold) {
          return new Promise(resolve => transport.pending.push(resolve))
        }

        return Promise.resolve(transport.result)
      }
    }
  }
})

const NOT_DONE = 'Hermes finished that request without a spoken result.'

const said = (text: string): LiveTranscriptFragment[] => [{ endMs: 1_000, speaker: 'user', startMs: 0, text }]

const userRow = (id: string, text: string): ChatMessage => ({ id, parts: [{ text, type: 'text' }], role: 'user' })

const toolPart = (name: string) =>
  ({ args: {}, argsText: '{}', result: 'ok', toolCallId: `call-${name}`, toolName: name, type: 'tool-call' }) as const

function mount(messages: ChatMessage[]) {
  const onSubmit = vi.fn(async (text: string) => {
    messages.push(userRow(`u${countUserRows(messages) + 1}`, text))
  })

  const onInterrupt = vi.fn(async () => undefined)

  const hook = renderHook(
    ({ busy }: { busy: boolean }) =>
      useVoiceLiveConversation({
        busy,
        consumePendingResponse: vi.fn(),
        enabled: true,
        onInterrupt,
        onSubmit,
        seedHistory: () => [],
        turnReply: rowsBefore => liveTurnReply(messages, rowsBefore),
        userRowCount: () => countUserRows(messages)
      }),
    { initialProps: { busy: false } }
  )

  return { hook, onInterrupt, onSubmit }
}

async function startSession(hook: ReturnType<typeof mount>['hook']): Promise<FakeSession> {
  await act(async () => {
    await hook.result.current.start()
  })

  return transport.sessions.at(-1) as FakeSession
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

function setBusy(hook: ReturnType<typeof mount>['hook'], busy: boolean) {
  act(() => hook.rerender({ busy }))
}

beforeEach(() => {
  vi.useFakeTimers()
  clearNotifications()
  transport.hold = false
  transport.pending.length = 0
  transport.result = { status: 'confirmed' }
  transport.sessions.length = 0
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('GPT-Live delegation lifetime', () => {
  it('speaks the final answer of a ~30 s multi-tool turn whose busy state flickers off (first turn of a new chat)', async () => {
    const messages: ChatMessage[] = []
    const { hook, onSubmit } = mount(messages)
    const session = await startSession(hook)

    act(() => session.handlers.onDelegation('deleg_1', said('what did I work on yesterday')))
    await advance(0)
    expect(onSubmit).toHaveBeenCalledWith('what did I work on yesterday', expect.any(String))

    // busy flips on and off while the new chat gets its id, before the turn really runs.
    setBusy(hook, true)
    await advance(200)
    setBusy(hook, false)
    await advance(3_000)

    // The turn runs: several tool calls, empty assistant bubbles between them.
    setBusy(hook, true)
    messages.push({ id: 'a1', parts: [toolPart('skill_view')], pending: true, role: 'assistant' })
    await advance(8_000)
    messages[1] = {
      id: 'a1',
      parts: [toolPart('skill_view'), toolPart('search_files')],
      pending: true,
      role: 'assistant'
    }
    // A gap between steps where busy drops briefly.
    setBusy(hook, false)
    await advance(600)
    setBusy(hook, true)
    await advance(20_000)

    expect(session.spoken).toEqual([])
    expect(session.thoughts).not.toContain(NOT_DONE)
    expect(hook.result.current.status).toBe('thinking')

    messages[1] = {
      completedAt: 32,
      id: 'a1',
      parts: [toolPart('skill_view'), toolPart('session_search'), { text: 'You fixed the NAS backups.', type: 'text' }],
      role: 'assistant'
    }
    setBusy(hook, false)
    await advance(400)

    expect(session.spoken).toEqual(['You fixed the NAS backups.'])
    expect(session.thoughts).not.toContain(NOT_DONE)
  })

  it('still speaks a reply that lands after the voice was told none came', async () => {
    const messages: ChatMessage[] = []
    const { hook } = mount(messages)
    const session = await startSession(hook)

    act(() => session.handlers.onDelegation('deleg_1', said('run the backup')))
    await advance(20_000)
    expect(session.thoughts).toContain(NOT_DONE)
    expect(hook.result.current.status).toBe('listening')

    messages.push({ completedAt: 40, id: 'a1', parts: [{ text: 'Backup finished.', type: 'text' }], role: 'assistant' })
    await advance(400)

    expect(session.spoken).toEqual(['Backup finished.'])
  })

  it('waits for the interrupted turn and never speaks its last bubble for the superseding delegation', async () => {
    const messages: ChatMessage[] = [
      userRow('u1', 'first question'),
      { id: 'a1', parts: [toolPart('web_search')], pending: true, role: 'assistant' }
    ]

    const { hook, onInterrupt, onSubmit } = mount(messages)
    setBusy(hook, true)
    const session = await startSession(hook)

    onInterrupt.mockImplementation(async () => {
      messages[1] = {
        completedAt: 5,
        id: 'a1',
        interrupted: true,
        parts: [{ text: 'Operation interrupted.', type: 'text' }],
        role: 'assistant'
      }
    })

    act(() => session.handlers.onDelegation('deleg_2', said('actually, the weather in Paris')))
    await advance(0)

    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(onInterrupt.mock.invocationCallOrder[0]).toBeLessThan(onSubmit.mock.invocationCallOrder[0])

    // The old turn goes idle before the new one is seen running.
    setBusy(hook, false)
    await advance(3_000)
    setBusy(hook, true)
    await advance(9_000)

    expect(session.spoken).toEqual([])
    expect(session.thoughts).not.toContain(NOT_DONE)

    messages.push({
      completedAt: 20,
      id: 'a2',
      parts: [{ text: 'Sunny, 21 degrees.', type: 'text' }],
      role: 'assistant'
    })
    setBusy(hook, false)
    await advance(400)

    expect(session.spoken).toEqual(['Sunny, 21 degrees.'])
  })

  it('surfaces an undeliverable result: a toast, and the voice says it is in the chat', async () => {
    const messages: ChatMessage[] = []
    const { hook } = mount(messages)
    const session = await startSession(hook)
    transport.result = { reason: 'incomplete', status: 'failed' }

    act(() => session.handlers.onDelegation('deleg_1', said('status of the NAS')))
    await advance(0)
    messages.push({
      completedAt: 3,
      id: 'a1',
      parts: [{ text: 'All pools healthy.', type: 'text' }],
      role: 'assistant'
    })
    await advance(400)

    expect(session.spoken).toEqual(['All pools healthy.', UNDELIVERED_REPLY_NOTICE])
    expect($notifications.get()[0]).toMatchObject({
      message: en.notifications.voice.liveReplyUndelivered,
      title: en.notifications.voice.liveError
    })
  })

  it('stays quiet when the user ends the call while the result is being delivered', async () => {
    const messages: ChatMessage[] = []
    const { hook } = mount(messages)
    const session = await startSession(hook)
    transport.hold = true

    act(() => session.handlers.onDelegation('deleg_1', said('status of the NAS')))
    await advance(0)
    messages.push({
      completedAt: 3,
      id: 'a1',
      parts: [{ text: 'All pools healthy.', type: 'text' }],
      role: 'assistant'
    })
    await advance(400)
    expect(transport.pending).toHaveLength(1)

    await act(async () => {
      await hook.result.current.end()
    })
    await act(async () => {
      transport.pending[0]({ reason: 'closed', status: 'failed' })
      await vi.advanceTimersByTimeAsync(0)
    })

    expect($notifications.get()).toHaveLength(0)
    expect(session.spoken).toEqual(['All pools healthy.'])
  })

  it('reports a session that dropped mid-delivery', async () => {
    const messages: ChatMessage[] = []
    const { hook } = mount(messages)
    const session = await startSession(hook)
    transport.hold = true

    act(() => session.handlers.onDelegation('deleg_1', said('status of the NAS')))
    await advance(0)
    messages.push({
      completedAt: 3,
      id: 'a1',
      parts: [{ text: 'All pools healthy.', type: 'text' }],
      role: 'assistant'
    })
    await advance(400)

    act(() => session.handlers.onClosed('connection_lost', null))
    await act(async () => {
      transport.pending[0]({ reason: 'closed', status: 'failed' })
      await vi.advanceTimersByTimeAsync(0)
    })

    const messagesShown = $notifications.get().map(notification => notification.message)
    expect(messagesShown).toContain(en.notifications.voice.liveReplyUndelivered)
  })
})
