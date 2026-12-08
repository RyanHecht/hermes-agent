import { useEffect } from 'react'

import { $ensureChatSession } from '@/store/voice-timeline'

/** Publish the main chat's "this chat's session, created now if it has none" for the live-voice
 *  recorder: a call in a brand-new chat that never delegates still records its words, into a session
 *  created when it first has words to keep (a call that says nothing creates none). Tiles always have
 *  their session and never read this. */
export function usePublishEnsureChatSession(
  activeSessionIdRef: { readonly current: null | string },
  createSession: (preview: null) => Promise<null | string>
) {
  useEffect(() => {
    $ensureChatSession.set(async () => activeSessionIdRef.current ?? (await createSession(null)))

    return () => $ensureChatSession.set(null)
  }, [activeSessionIdRef, createSession])
}
