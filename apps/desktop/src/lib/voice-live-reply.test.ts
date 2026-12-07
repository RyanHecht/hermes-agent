import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'

import {
  countUserRows,
  IDLE_SETTLE_MS,
  liveTurnReply,
  nextTurnStep,
  ON_SCREEN_ONLY,
  spokenPart,
  SUBMIT_SETTLE_GRACE_MS
} from './voice-live-reply'

// The voice must get its delegation's settled answer: not an empty bubble
// between tool calls, not narration written before a tool, and not the last
// bubble of an earlier (interrupted) turn.

const user = (id: string, text: string): ChatMessage => ({ id, parts: [{ text, type: 'text' }], role: 'user' })

const tool = (name: string) =>
  ({ args: {}, argsText: '{}', result: 'ok', toolCallId: `call-${name}`, toolName: name, type: 'tool-call' }) as const

function assistant(id: string, parts: ChatMessage['parts'], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, parts, role: 'assistant', ...extra }
}

describe('liveTurnReply', () => {
  it('waits for the delegation’s own user row', () => {
    const earlier = [user('u1', 'hi'), assistant('a1', [{ text: 'Hello.', type: 'text' }], { completedAt: 1 })]

    expect(countUserRows(earlier)).toBe(1)
    expect(liveTurnReply(earlier, 1)).toBeNull()
  })

  it('stays unsettled through a multi-step tool turn with empty bubbles, then returns only the answer', () => {
    const messages: ChatMessage[] = [
      user('u1', 'what did I do yesterday'),
      assistant('a1', [tool('skill_view'), tool('search_files')], { pending: true })
    ]

    expect(liveTurnReply(messages, 0)).toMatchObject({ settled: false, text: '' })

    messages[1] = assistant('a1', [{ text: 'Let me look that up.', type: 'text' }, tool('session_search')], {
      pending: true
    })
    expect(liveTurnReply(messages, 0)).toMatchObject({ settled: false, text: '' })

    messages[1] = assistant(
      'a1',
      [
        { text: 'Let me look that up.', type: 'text' },
        tool('session_search'),
        { text: 'You fixed the NAS.', type: 'text' }
      ],
      { completedAt: 2 }
    )
    expect(liveTurnReply(messages, 0)).toEqual({
      failed: false,
      id: 'a1',
      pending: false,
      settled: true,
      text: 'You fixed the NAS.'
    })
  })

  it('skips sealed narration interims and takes the final bubble', () => {
    const messages: ChatMessage[] = [
      user('u1', 'check'),
      assistant('n1', [{ text: 'Checking the logs first.', type: 'text' }], { completedAt: 1, interim: true }),
      assistant('a2', [{ text: 'All green.', type: 'text' }], { completedAt: 2 })
    ]

    expect(liveTurnReply(messages, 0)).toMatchObject({ id: 'a2', settled: true, text: 'All green.' })
  })

  it('never takes an earlier turn’s bubble that lands after a superseding delegation', () => {
    // The interrupted turn's last bubble settles while the new prompt is being submitted.
    const messages: ChatMessage[] = [
      user('u1', 'first question'),
      assistant('a1', [{ text: 'Operation interrupted.', type: 'text' }], { completedAt: 1, interrupted: true })
    ]

    expect(liveTurnReply(messages, 1)).toBeNull()

    messages.push(user('u2', 'second question'))
    expect(liveTurnReply(messages, 1)).toBeNull()

    messages.push(assistant('a2', [{ text: 'Second answer.', type: 'text' }], { completedAt: 3 }))
    expect(liveTurnReply(messages, 1)).toMatchObject({ id: 'a2', text: 'Second answer.' })
  })

  it('marks an error turn as settled and failed, with nothing to speak', () => {
    const messages: ChatMessage[] = [user('u1', 'go'), assistant('a1', [], { completedAt: 1, error: 'provider down' })]

    expect(liveTurnReply(messages, 0)).toMatchObject({ failed: true, settled: true, text: '' })
  })
})

describe('nextTurnStep', () => {
  const speakable = (text: string) => text
  const waiting = { idleSince: null, lateUntil: 0, phase: 'waiting' as const, submittedAt: 0 }
  const reply = { failed: false, id: 'a1', pending: false, settled: false, text: 'Done.' }

  it('does not end a delegation on idle alone before the grace, even with an unsettled empty bubble', () => {
    const idle = { ...waiting, idleSince: 1_000 }

    expect(nextTurnStep(idle, { ...reply, text: '' }, 1_000 + IDLE_SETTLE_MS, speakable)).toEqual({ kind: 'wait' })
    expect(nextTurnStep(idle, null, SUBMIT_SETTLE_GRACE_MS + 2 * IDLE_SETTLE_MS, speakable)).toEqual({
      failed: false,
      kind: 'answerless'
    })
  })

  it('delivers a settled answer at once, and an unsettled one only after the gateway stayed idle', () => {
    expect(nextTurnStep(waiting, { ...reply, settled: true }, 10, speakable)).toEqual({
      kind: 'deliver',
      text: 'Done.'
    })
    expect(nextTurnStep({ ...waiting, idleSince: 0 }, reply, IDLE_SETTLE_MS - 1, speakable)).toEqual({ kind: 'wait' })
    expect(nextTurnStep({ ...waiting, idleSince: 0 }, reply, IDLE_SETTLE_MS, speakable)).toEqual({
      kind: 'deliver',
      text: 'Done.'
    })
  })

  it('keeps a late delegation open for a late answer until it expires', () => {
    const late = { ...waiting, lateUntil: 100, phase: 'late' as const }

    expect(nextTurnStep(late, null, 50, speakable)).toEqual({ kind: 'wait' })
    expect(nextTurnStep(late, { ...reply, settled: true }, 60, speakable)).toEqual({ kind: 'deliver', text: 'Done.' })
    expect(nextTurnStep(late, null, 101, speakable)).toEqual({ kind: 'expire' })
  })
})

// A delegation sent with the chat in view lets the reply put what is better seen than heard after the
// screen marker: the chat shows it, the voice never says it.
describe('spokenPart', () => {
  it('speaks only what comes before the screen marker', () => {
    const reply = 'Three trains go tomorrow morning; the times are on your screen.\n\n[//]: # (screen)\n\n| 07:10 | 08:40 |'

    expect(spokenPart(reply)).toBe('Three trains go tomorrow morning; the times are on your screen.')
  })

  it('speaks the whole reply when there is no marker', () => {
    expect(spokenPart('It is 18 degrees.')).toBe('It is 18 degrees.')
  })

  it('says the answer is on screen when nothing comes before the marker', () => {
    expect(spokenPart('[//]: # (screen)\nhttps://example.com/timetable')).toBe(ON_SCREEN_ONLY)
  })
})
