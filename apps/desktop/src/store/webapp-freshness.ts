/**
 * A Webapp tab outlives the bundle it loaded: the gateway restarts with a new
 * one (an update, a redeploy) and the socket reconnects, but the tab keeps
 * running the old code until it is reloaded. Nothing told the user, and a tab
 * open across a deploy silently ran without the deployed changes (a live call
 * was not recorded on 2026-12-08 because its tab predated the recorder).
 *
 * The served `index.html` names the build's entry module (a content-hashed
 * `assets/index-<hash>.js`); it is fetched again when the tab comes back into
 * view and every `CHECK_INTERVAL_MS`, and when it names another module than the
 * one this page runs, the user is offered a reload. Offered, never done: a
 * reload would end a live call or drop an unsent draft.
 *
 * Browser host only: native Desktop ships its renderer with the app.
 */

import { runtimeTranslations } from '@/i18n/runtime'
import { isBrowserHostedDesktop } from '@/lib/platform'

import { notify } from './notifications'

const CHECK_INTERVAL_MS = 15 * 60_000
const NOTICE_ID = 'webapp-newer-build'
const ENTRY = /<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/i

/** The entry module an `index.html` loads, as written in it, or `null`. */
export function entryScriptOf(html: string): null | string {
  return ENTRY.exec(html)?.[1] ?? null
}

/** Same module, whichever way the two pages spell its URL. */
function sameModule(a: string, b: string, base: string): boolean {
  return new URL(a, base).pathname === new URL(b, base).pathname
}

/** The part of `document` the watch uses. */
export interface VisibilitySource {
  addEventListener: (type: 'visibilitychange', listener: () => void) => void
  removeEventListener: (type: 'visibilitychange', listener: () => void) => void
  readonly visibilityState: DocumentVisibilityState
}

export interface FreshnessWatch {
  /** The entry module this page runs. */
  loaded: string
  /** The served `index.html`, uncached, or `null` when it could not be read. */
  fetchIndex: () => Promise<null | string>
  /** Called once, the first time a different build is served. */
  onNewer: () => void
  base: string
  doc: VisibilitySource
  intervalMs?: number
}

/** Watch for a newer served build; returns a stop function. */
export function watchWebappFreshness({
  base,
  doc,
  fetchIndex,
  intervalMs = CHECK_INTERVAL_MS,
  loaded,
  onNewer
}: FreshnessWatch): () => void {
  let told = false
  let checking = false

  const check = async () => {
    if (told || checking) {
      return
    }

    checking = true

    try {
      const served = entryScriptOf((await fetchIndex()) ?? '')

      if (served && !sameModule(served, loaded, base)) {
        told = true
        onNewer()
      }
    } finally {
      checking = false
    }
  }

  const onVisible = () => {
    if (doc.visibilityState === 'visible') {
      void check()
    }
  }

  doc.addEventListener('visibilitychange', onVisible)
  const timer = setInterval(() => void check(), intervalMs)

  return () => {
    doc.removeEventListener('visibilitychange', onVisible)
    clearInterval(timer)
  }
}

async function fetchServedIndex(): Promise<null | string> {
  try {
    const response = await fetch(new URL('./', window.location.href), { cache: 'no-store', credentials: 'same-origin' })

    return response.ok ? await response.text() : null
  } catch {
    return null
  }
}

export function installWebappFreshnessCheck(): () => void {
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src]')
  const loaded = script?.getAttribute('src')

  // A dev server serves source modules (`/src/entry.ts`), not a hashed build: nothing to compare.
  if (!isBrowserHostedDesktop() || !loaded || !/\/assets\//.test(loaded)) {
    return () => {}
  }

  return watchWebappFreshness({
    base: window.location.href,
    doc: document,
    fetchIndex: fetchServedIndex,
    loaded,
    onNewer: () => {
      const copy = runtimeTranslations().notifications.webapp
      notify({
        action: { label: copy.reload, onClick: () => window.location.reload() },
        // Stays until acted on or dismissed: an info toast otherwise fades in five seconds.
        durationMs: 0,
        id: NOTICE_ID,
        kind: 'info',
        message: copy.newerMessage,
        persistent: true,
        title: copy.newerTitle
      })
    }
  })
}
