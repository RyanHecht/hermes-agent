// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type VoiceLiveHandlers, VoiceLiveSession } from './voice-live'

// A spoken result is only "delivered" once GPT-Live acknowledges it
// (`session.commentary.appended`, matched on `client_event_id`). Until then it
// stays queued: a channel that is not open yet is waited for, a
// `context_injection_incomplete` is retried, and anything that never reaches
// the voice comes back as `failed` instead of silently counting as spoken
// (#151405).

interface FakeChannel {
  readyState: RTCDataChannelState
  sent: Array<Record<string, unknown>>
  send: (data: string) => void
  close: () => void
}

function fakeChannel(readyState: RTCDataChannelState = 'open'): FakeChannel {
  const channel: FakeChannel = {
    close: () => undefined,
    readyState,
    send: data => {
      channel.sent.push(JSON.parse(data) as Record<string, unknown>)
    },
    sent: []
  }

  return channel
}

interface SessionInternals {
  events: FakeChannel
  started: boolean
  handleEvent: (raw: string) => void
  finish: (reason: string, usage: null | number) => void
}

function liveSession(channel: FakeChannel, onError = vi.fn()) {
  const handlers: VoiceLiveHandlers = { onClosed: () => undefined, onDelegation: () => undefined, onError }
  const session = new VoiceLiveSession(handlers)
  const internals = session as unknown as SessionInternals
  internals.events = channel
  internals.started = true
  const server = (event: Record<string, unknown>) => internals.handleEvent(JSON.stringify(event))

  return { internals, server, session }
}

const appends = (channel: FakeChannel) => channel.sent.filter(event => event.type === 'session.commentary.append')

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('GPT-Live result delivery', () => {
  it('resolves confirmed only when the vendor acknowledges the append', async () => {
    const channel = fakeChannel()
    const { server, session } = liveSession(channel)
    let result: unknown = null
    void session.speak('deleg_1', 'The build passed.').then(value => (result = value))

    await vi.advanceTimersByTimeAsync(0)
    expect(appends(channel)).toHaveLength(1)
    expect(appends(channel)[0]).toMatchObject({ content: 'The build passed.', delegation_id: 'deleg_1' })
    expect(result).toBeNull()

    server({ client_event_id: appends(channel)[0].event_id, type: 'session.commentary.appended' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result).toEqual({ status: 'confirmed' })
  })

  it('re-sends an append the vendor reports as context_injection_incomplete, without a toast', async () => {
    const channel = fakeChannel()
    const onError = vi.fn()
    const { server, session } = liveSession(channel, onError)
    const delivery = session.speak('deleg_1', 'Three files changed.')

    await vi.advanceTimersByTimeAsync(0)
    const first = appends(channel)[0]
    server({ error: { client_event_id: first.event_id, code: 'context_injection_incomplete' }, type: 'error' })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(appends(channel)).toHaveLength(2)
    const second = appends(channel)[1]
    expect(second.event_id).not.toBe(first.event_id)
    expect(second.content).toBe('Three files changed.')

    server({ client_event_id: second.event_id, type: 'session.commentary.appended' })
    await expect(delivery).resolves.toEqual({ status: 'confirmed' })
    expect(onError).not.toHaveBeenCalled()
  })

  it('gives up after repeated incomplete injections and reports the failure', async () => {
    const channel = fakeChannel()
    const { server, session } = liveSession(channel)
    let result: unknown = null
    void session.speak('deleg_1', 'Done.').then(value => (result = value))

    for (let attempt = 0; attempt < 10 && result === null; attempt += 1) {
      await vi.advanceTimersByTimeAsync(5_000)
      const last = appends(channel).at(-1)

      if (last) {
        server({ error: { client_event_id: last.event_id, code: 'context_injection_incomplete' }, type: 'error' })
      }

      await vi.advanceTimersByTimeAsync(0)
    }

    expect(result).toEqual({ reason: 'incomplete', status: 'failed' })
    expect(appends(channel)).toHaveLength(4)
  })

  it('queues the append until the data channel opens', async () => {
    const channel = fakeChannel('connecting')
    const { server, session } = liveSession(channel)
    const delivery = session.speak('deleg_1', 'Ready.')

    await vi.advanceTimersByTimeAsync(1_000)
    expect(appends(channel)).toHaveLength(0)

    channel.readyState = 'open'
    await vi.advanceTimersByTimeAsync(200)
    expect(appends(channel)).toHaveLength(1)

    server({ client_event_id: appends(channel)[0].event_id, type: 'session.commentary.appended' })
    await expect(delivery).resolves.toEqual({ status: 'confirmed' })
  })

  it('fails instead of dropping the result when the channel never opens', async () => {
    const channel = fakeChannel('closing')
    const { session } = liveSession(channel)
    let result: unknown = null
    void session.speak('deleg_1', 'Ready.').then(value => (result = value))

    await vi.advanceTimersByTimeAsync(60_000)

    expect(appends(channel)).toHaveLength(0)
    expect(result).toEqual({ reason: 'channel_unavailable', status: 'failed' })
  })

  it('fails pending deliveries when the session ends', async () => {
    const channel = fakeChannel()
    const { internals, session } = liveSession(channel)
    const delivery = session.speak('deleg_1', 'Ready.')

    await vi.advanceTimersByTimeAsync(0)
    internals.finish('connection_lost', null)

    await expect(delivery).resolves.toEqual({ reason: 'closed', status: 'failed' })
  })

  it('reports an unacknowledged append as unconfirmed and never sends it twice', async () => {
    const channel = fakeChannel()
    const { session } = liveSession(channel)
    const delivery = session.speak('deleg_1', 'Ready.')

    await vi.advanceTimersByTimeAsync(30_000)

    await expect(delivery).resolves.toEqual({ status: 'unconfirmed' })
    expect(appends(channel)).toHaveLength(1)
  })

  it('keeps waiting for the acknowledgement while the session is in standby', async () => {
    const channel = fakeChannel()
    const { server, session } = liveSession(channel)
    let result: unknown = null
    void session.speak('deleg_1', 'Ready.').then(value => (result = value))

    await vi.advanceTimersByTimeAsync(0)
    server({ type: 'session.paused' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(result).toBeNull()

    server({ type: 'session.resumed' })
    server({ client_event_id: appends(channel)[0].event_id, type: 'session.commentary.appended' })
    await vi.advanceTimersByTimeAsync(0)

    expect(result).toEqual({ status: 'confirmed' })
  })

  it('reports a rejected append as failed and leaves unrelated errors to the toast', async () => {
    const channel = fakeChannel()
    const onError = vi.fn()
    const { server, session } = liveSession(channel, onError)
    const delivery = session.speak('deleg_1', 'Ready.')

    await vi.advanceTimersByTimeAsync(0)
    server({
      error: { client_event_id: appends(channel)[0].event_id, code: 'invalid_value', message: 'unknown delegation' },
      type: 'error'
    })

    await expect(delivery).resolves.toEqual({ detail: 'unknown delegation', reason: 'rejected', status: 'failed' })
    expect(onError).not.toHaveBeenCalled()

    server({ error: { code: 'rate_limited', message: 'slow down' }, type: 'error' })
    expect(onError).toHaveBeenCalledWith('slow down', false)
  })

  it('sends a long result as ordered chunks, each one acknowledged before the next', async () => {
    const channel = fakeChannel()
    const { server, session } = liveSession(channel)
    const delivery = session.speak('deleg_1', 'This sentence is part of a long answer. '.repeat(80))

    for (let index = 0; index < 10; index += 1) {
      await vi.advanceTimersByTimeAsync(0)
      const sent = appends(channel)

      if (sent.length !== index + 1) {
        break
      }

      server({ client_event_id: sent[index].event_id, type: 'session.commentary.appended' })
    }

    await expect(delivery).resolves.toEqual({ status: 'confirmed' })
    expect(appends(channel).length).toBeGreaterThan(1)
  })
})
