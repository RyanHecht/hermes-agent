import { useStore } from '@nanostores/react'
import { createContext, type FC, memo, useContext } from 'react'

import { Badge } from '@/components/ui/badge'
import { useI18n } from '@/i18n'
import { AudioLines, ChevronDown, ChevronRight, Mic } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { callMinutes, type VoiceLine, type VoiceSegment } from '@/lib/voice-timeline'
import { $voiceCallOpen, setVoiceCallOpen, voiceCallOpen } from '@/store/voice-timeline'

import { MessageTimelineTimestamp, TimelineTimestamp } from './timeline-timestamp'

/**
 * A live voice call's lines in the thread (display only; `lib/voice-timeline.ts`
 * decides where they go). Quieter than chat bubbles: small muted text with a
 * waveform mark and a "voice only" / "spoken by voice" / "spoken summary" tag,
 * so a reader tells at a glance what reached Hermes and what stayed in the call.
 */

/** User turns that came from a voice call, for their "from voice" mark. */
export const VoiceTurnsContext = createContext<ReadonlySet<string>>(new Set())

export function useTurnFromVoice(messageId: string | undefined): boolean {
  const fromVoice = useContext(VoiceTurnsContext)

  return Boolean(messageId && fromVoice.has(messageId))
}

/** The small mark under a user bubble that was spoken on a call, not typed. */
export const FromVoiceBadge: FC = () => {
  const { t } = useI18n()

  return (
    <Badge data-slot="voice-from-voice" size="xs" variant="muted">
      <Mic aria-hidden="true" />
      {t.assistant.thread.voiceCall.fromVoice}
    </Badge>
  )
}

/** A user bubble's timestamp row: with the "from voice" mark when the bubble was spoken on a call. */
export const UserMessageTimestamp: FC<{ messageId: string }> = ({ messageId }) =>
  useTurnFromVoice(messageId) ? (
    <span className="flex items-center justify-end gap-1.5 self-end pr-1.5">
      <FromVoiceBadge />
      <MessageTimelineTimestamp />
    </span>
  ) : (
    <MessageTimelineTimestamp className="self-end pr-1.5" />
  )

const VoiceLineRow: FC<{ line: VoiceLine }> = ({ line }) => {
  const copy = useI18n().t.assistant.thread.voiceCall
  const user = line.speaker === 'user'

  const tag = line.kind === 'spoken-summary' ? copy.spokenSummary : user ? copy.voiceOnly : copy.spokenByVoice

  return (
    <li
      className={cn('flex min-w-0 flex-col gap-0.5', user ? 'items-end' : 'items-start')}
      data-kind={line.kind}
      data-slot="voice-line"
      data-speaker={line.speaker}
    >
      <p
        className={cn(
          // Quieter than a chat bubble: smaller ink, no fill, a dashed hairline (it never reached the
          // chat), and a narrower measure so it reads as an aside on narrow screens too.
          'max-w-[min(85%,36rem)] rounded-lg border border-dashed border-(--ui-stroke-tertiary) px-2.5 py-1.5',
          'text-[0.8125rem] leading-5 wrap-break-word whitespace-pre-wrap text-(--ui-text-secondary)'
        )}
      >
        {line.text}
      </p>
      <span className="flex items-center gap-1.5 px-1">
        <Badge size="xs" variant="outline">
          <AudioLines aria-hidden="true" />
          {tag}
        </Badge>
        <TimelineTimestamp timestamp={line.spokenAt} />
      </span>
    </li>
  )
}

/** One run of a call's lines; the call's first run carries its header and the show/hide toggle. */
const VoiceSegmentBlock: FC<{ segment: VoiceSegment }> = ({ segment }) => {
  const copy = useI18n().t.assistant.thread.voiceCall
  const openByCall = useStore($voiceCallOpen)
  const header = segment.header
  const open = voiceCallOpen(openByCall, segment.callId, segment.latest)
  const shown = open && segment.lines.length > 0

  if (!header && !shown) {
    return null
  }

  return (
    <section
      aria-label={copy.title}
      className="flex min-w-0 flex-col gap-1.5"
      data-call={segment.callId}
      data-slot="voice-call-segment"
    >
      {header && (
        <button
          aria-expanded={open}
          aria-label={open ? copy.hide : copy.show}
          className={cn(
            // The composer's control token: 24px on desktop, a 44px touch target in browser touch layouts
            // (DESIGN.md Layout).
            'mx-auto flex min-h-(--composer-control-size) items-center gap-1.5 rounded-full px-2.5',
            'text-[0.6875rem] text-muted-foreground transition-colors duration-100 hover:text-foreground hover:transition-none'
          )}
          data-slot="voice-call-header"
          onClick={() => setVoiceCallOpen(segment.callId, !open)}
          type="button"
        >
          {open ? (
            <ChevronDown aria-hidden="true" className="size-3" />
          ) : (
            <ChevronRight aria-hidden="true" className="size-3" />
          )}
          <AudioLines aria-hidden="true" className="size-3" />
          <span>
            {copy.title} · {copy.duration(callMinutes(header.beganAt, header.endedAt))}
          </span>
          <TimelineTimestamp timestamp={header.beganAt} />
        </button>
      )}
      {shown && (
        <ol className="flex min-w-0 flex-col gap-1.5">
          {segment.lines.map(line => (
            <VoiceLineRow key={line.id} line={line} />
          ))}
        </ol>
      )}
    </section>
  )
}

export const VoiceSegments = memo(function VoiceSegments({ segments }: { segments?: readonly VoiceSegment[] }) {
  if (!segments?.length) {
    return null
  }

  return (
    <div className="flex min-w-0 flex-col gap-(--conversation-turn-gap)" data-slot="voice-call-lines">
      {segments.map(segment => (
        <VoiceSegmentBlock key={segment.key} segment={segment} />
      ))}
    </div>
  )
})
