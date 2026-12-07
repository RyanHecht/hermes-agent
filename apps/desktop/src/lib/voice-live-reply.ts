import type { ChatMessage } from '@/lib/chat-messages'

/**
 * The answer a GPT-Live delegation is waiting for, read from the chat.
 *
 * A delegation becomes one Hermes turn: its user row, then assistant bubbles —
 * narration sealed as interims, tool calls, and finally the answer, settled by
 * `message.complete` (`completedAt`, no longer pending or interim). The voice
 * must get that settled answer and nothing earlier: a turn with several tool
 * calls goes idle-looking between steps (empty bubbles, `busy` flickering while
 * a new chat gets its id), and an interrupted turn's last bubble can land after
 * the next delegation was submitted.
 */
export interface LiveTurnReply {
  /** The bubble that carries the answer. */
  id: string
  /** The answer: the bubble's text after its last tool call (narration before it is not part of it). */
  text: string
  /** `message.complete` or a turn error settled the bubble. */
  settled: boolean
  /** Still streaming. */
  pending: boolean
  /** The turn ended in an error. */
  failed: boolean
}

/** The line a reply puts between what is said and what is only shown (`gateway/session_surface.py`
 *  `SCREEN_MARKER`, taught to the model when the delegation says the chat is on screen). A Markdown
 *  comment, so the chat bubble renders nothing for it. */
const SCREEN_MARKER = /^[ \t]*\[\/\/\]:[ \t]*#[ \t]*\(screen\)[ \t]*$/m

/** Said when a reply put everything on screen and nothing before the marker. */
export const ON_SCREEN_ONLY = 'The answer is on your screen.'

/** The part of a reply the voice says: everything before the screen marker (all of it without one). */
export function spokenPart(text: string): string {
  const marker = SCREEN_MARKER.exec(text)

  if (!marker) {
    return text
  }

  return text.slice(0, marker.index).trim() || ON_SCREEN_ONLY
}

/** How many user rows the chat has: the anchor a delegation records before it submits. */
export function countUserRows(messages: ChatMessage[]): number {
  return messages.reduce((count, message) => count + (message.role === 'user' ? 1 : 0), 0)
}

function answerText(message: ChatMessage): string {
  const lastTool = message.parts.findLastIndex(part => part.type === 'tool-call')

  return message.parts
    .slice(lastTool + 1)
    .map(part => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim()
}

/**
 * The reply of the turn whose user row is the first one after `userRowsBefore` user rows, or null
 * while that row has not appeared or has no answer bubble yet. Counting rows rather than keeping an
 * id survives the id rewrites a new chat goes through when the gateway assigns its session id.
 */
export function liveTurnReply(messages: ChatMessage[], userRowsBefore: number): LiveTurnReply | null {
  let seen = 0
  let start = -1

  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === 'user') {
      seen += 1

      if (seen === userRowsBefore + 1) {
        start = index

        break
      }
    }
  }

  if (start < 0) {
    return null
  }

  const reply = messages
    .slice(start + 1)
    .findLast(message => message.role === 'assistant' && !message.hidden && !message.interim)

  if (!reply) {
    return null
  }

  const failed = Boolean(reply.error)

  return {
    failed,
    id: reply.id,
    pending: Boolean(reply.pending),
    settled: !reply.pending && (reply.completedAt !== undefined || failed),
    text: failed ? '' : answerText(reply)
  }
}

/** How long a delegation waits for its turn's reply before telling the voice none came (it keeps
 *  listening for a late one). */
export const SUBMIT_SETTLE_GRACE_MS = 15_000
/** How long the gateway must show no running turn before an unsettled reply bubble counts as
 *  final. `busy` flickers off between steps and while a new chat gets its id. */
export const IDLE_SETTLE_MS = 2_000

/** What a watched delegation needs from the reply loop's clock. */
export interface TurnClock {
  /** waiting: no reply yet; late: the voice was told none came. Other phases are not watched. */
  phase: 'delivering' | 'done' | 'late' | 'waiting'
  submittedAt: number
  /** Since when the gateway has shown no running turn; null while busy. */
  idleSince: null | number
  lateUntil: number
}

export type TurnStep =
  /** The final answer is in: hand it to the voice. */
  | { kind: 'deliver'; text: string }
  /** The turn ended (or never showed up) with nothing to say: tell the voice, keep watching. */
  | { kind: 'answerless'; failed: boolean }
  /** Stop watching. */
  | { kind: 'expire' }
  | { kind: 'wait' }

/**
 * The reply loop's decision for one tick. `busy` alone never ends a delegation: only a settled
 * answer, a settled answerless bubble, or the grace running out while idle does.
 */
export function nextTurnStep(
  turn: TurnClock,
  reply: LiveTurnReply | null,
  now: number,
  speakable: (text: string) => string
): TurnStep {
  const idleFor = turn.idleSince === null ? 0 : now - turn.idleSince
  // A bubble rehydrated without `completedAt` counts once the gateway has stayed idle.
  const final = reply !== null && (reply.settled || (!reply.pending && idleFor >= IDLE_SETTLE_MS))
  const text = final ? speakable(reply.text).trim() : ''

  if (text) {
    return { kind: 'deliver', text }
  }

  const answerless = Boolean(reply?.settled)

  if (turn.phase === 'waiting') {
    const graceOver = idleFor >= IDLE_SETTLE_MS && now - turn.submittedAt >= SUBMIT_SETTLE_GRACE_MS

    return answerless || graceOver ? { failed: Boolean(reply?.failed), kind: 'answerless' } : { kind: 'wait' }
  }

  return answerless || now > turn.lateUntil ? { kind: 'expire' } : { kind: 'wait' }
}
