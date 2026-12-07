/**
 * Browser-hosted Desktop has no Electron `<webview>`, so a live web preview
 * mounts a sandboxed iframe instead. The frame is opaque to this renderer
 * (no console, history, page reader, or input channel); the pane only
 * navigates it.
 */

import type { RefObject } from 'react'

import { $previewTrustedOrigins } from '@/store/preview-trusted-origins'

/** The stock sandbox: no allow-same-origin, so the page runs in an opaque
 *  origin (no cookies, storage, IndexedDB, or service worker). */
export const PREVIEW_FRAME_SANDBOX = 'allow-forms allow-scripts'

/** For a URL whose origin is in `webapp.preview_trusted_origins`: the page
 *  runs as its own origin, so an app that needs its session cookie, storage,
 *  or a service worker (a self-hosted notes app, say) loads instead of
 *  hanging.
 *
 *  allow-scripts + allow-same-origin is only safe because the framed origin
 *  differs from the app's: the page keeps its own origin, which the browser's
 *  same-origin policy still keeps away from this renderer, its storage, and
 *  its API session. For the app's own origin the pair would let the page
 *  reach into its parent and remove its own sandbox, so that origin is never
 *  trusted (`previewFrameSandbox`), and a trusted page that navigates its
 *  frame back to the app's origin is caught on load (`mountBrowserPreviewFrame`).
 *  Sandbox flags are taken per navigation, so a trusted page that navigates
 *  its frame elsewhere carries them along: list only origins you control. */
export const TRUSTED_PREVIEW_FRAME_SANDBOX = `${PREVIEW_FRAME_SANDBOX} allow-same-origin allow-popups allow-downloads`

/** The sandbox for loading `url` in the preview frame. */
export function previewFrameSandbox(
  url: string,
  trustedOrigins: readonly string[] = $previewTrustedOrigins.get(),
  appOrigin: string = window.location.origin
): string {
  let origin: string

  try {
    const parsed = new URL(url)

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return PREVIEW_FRAME_SANDBOX
    }

    origin = parsed.origin
  } catch {
    return PREVIEW_FRAME_SANDBOX
  }

  return origin !== appOrigin && trustedOrigins.includes(origin) ? TRUSTED_PREVIEW_FRAME_SANDBOX : PREVIEW_FRAME_SANDBOX
}

/** The frame holds a document of the app's own origin (readable from here). */
function frameIsAppOrigin(frame: HTMLIFrameElement): boolean {
  try {
    const location = frame.contentWindow?.location

    return Boolean(location && /^https?:$/.test(location.protocol) && location.origin === window.location.origin)
  } catch {
    return false // cross-origin: the expected case
  }
}

/** The navigation calls the pane makes on its live preview surface — an
 *  Electron webview or the browser-hosted iframe. */
export interface PreviewNavigationSurface {
  loadURL?: (url: string) => Promise<void>
  reload?: () => void
}

export interface BrowserPreviewFrameOptions {
  host: HTMLElement
  navigationRef: RefObject<PreviewNavigationSurface | null>
  /** The frame reported a load failure for `url`. */
  onError: (url: string) => void
  setCurrentUrl: (url: string) => void
  setLoading: (loading: boolean) => void
  url: string
}

/** Mount the frame into `host` and publish it as the pane's navigation
 *  surface. Returns the mount effect's cleanup. */
export function mountBrowserPreviewFrame({
  host,
  navigationRef,
  onError,
  setCurrentUrl,
  setLoading,
  url
}: BrowserPreviewFrameOptions): () => void {
  const frame = document.createElement('iframe')
  frame.className = 'flex h-full w-full flex-1 border-0 bg-transparent'
  frame.referrerPolicy = 'no-referrer'
  // Browser-hosted previews deliberately grant no camera, microphone, or
  // clipboard capability. Fullscreen is the only delegated permission.
  frame.setAttribute('allow', 'fullscreen')

  // The sandbox attribute applies from the next navigation, so set it first.
  const navigate = (next: string) => {
    frame.setAttribute('sandbox', previewFrameSandbox(next))
    frame.src = next
  }

  navigate(url)

  const navigation: PreviewNavigationSurface = {
    loadURL: async next => {
      navigate(next)
      setCurrentUrl(next)
      setLoading(true)
    },
    reload: () => {
      const current = frame.src
      frame.src = 'about:blank'
      frame.src = current
      setLoading(true)
    }
  }

  const onLoad = () => {
    if (frame.getAttribute('sandbox') !== PREVIEW_FRAME_SANDBOX && frameIsAppOrigin(frame)) {
      // A trusted page sent its frame to the app's own origin, where
      // allow-same-origin would void the sandbox: back to the stock one.
      const escaped = frame.contentWindow?.location.href || frame.src
      navigate('about:blank')
      onError(escaped)
      setLoading(false)

      return
    }

    setCurrentUrl(frame.src)
    setLoading(false)
  }

  const onFrameError = () => {
    onError(frame.src || url)
    setLoading(false)
  }

  // A restored tab can mount before the config arrives: when the trusted list
  // changes, reload the frame if its page now needs the other sandbox.
  const stopTrustWatch = $previewTrustedOrigins.listen(() => {
    if (frame.src && frame.getAttribute('sandbox') !== previewFrameSandbox(frame.src)) {
      navigate(frame.src)
      setLoading(true)
    }
  })

  frame.addEventListener('load', onLoad)
  frame.addEventListener('error', onFrameError)
  host.appendChild(frame)
  navigationRef.current = navigation

  return () => {
    stopTrustWatch()
    if (navigationRef.current === navigation) {
      navigationRef.current = null
    }

    frame.removeEventListener('load', onLoad)
    frame.removeEventListener('error', onFrameError)
    frame.remove()
  }
}
