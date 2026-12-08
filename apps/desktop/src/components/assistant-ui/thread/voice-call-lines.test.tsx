import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { VoiceSegment } from '@/lib/voice-timeline'
import { resetVoiceTimelineForTests } from '@/store/voice-timeline'

import { VoiceSegments } from './voice-call-lines'

const header = { beganAt: 1_000, endedAt: 1_600, latest: true }

const segment = (key: string, latest: boolean, withHeader: boolean, text: string): VoiceSegment => ({
  callId: latest ? 'newest' : 'older',
  header: withHeader ? { ...header, latest } : null,
  key,
  latest,
  lines: [{ id: key, kind: 'voice-only', speaker: 'user', spokenAt: 1_000, text }]
})

describe('VoiceSegments', () => {
  afterEach(() => {
    cleanup()
    resetVoiceTimelineForTests()
  })

  it("shows every run of the newest call, and an older call's lines only once opened", () => {
    render(
      <VoiceSegments
        segments={[
          segment('o1', false, true, 'older words'),
          segment('n1', true, true, 'first run'),
          segment('n2', true, false, 'later run')
        ]}
      />
    )

    expect(screen.getByText('first run')).toBeTruthy()
    expect(screen.getByText('later run')).toBeTruthy()
    expect(screen.queryByText('older words')).toBeNull()

    const [olderHeader] = screen.getAllByRole('button')
    expect(olderHeader.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(olderHeader)
    expect(screen.getByText('older words')).toBeTruthy()
  })
})
