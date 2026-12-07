// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  $previewTrustedOrigins,
  normalizeTrustedOrigins,
  setPreviewTrustedOriginsFromConfig
} from '@/store/preview-trusted-origins'

import {
  mountBrowserPreviewFrame,
  PREVIEW_FRAME_SANDBOX,
  previewFrameSandbox,
  TRUSTED_PREVIEW_FRAME_SANDBOX
} from './preview-browser-frame'

const APP = 'https://hermes.example.com'
const NOTES = 'https://notes.example.com'

describe('normalizeTrustedOrigins', () => {
  it('keeps the origins of http(s) entries and drops the rest', () => {
    expect(
      normalizeTrustedOrigins([
        `${NOTES}/some/page?x=1`,
        'http://lan.example:8080',
        'file:///etc',
        'javascript:1',
        'nope',
        3,
        NOTES
      ])
    ).toEqual([NOTES, 'http://lan.example:8080'])
  })

  it('accepts a single string and treats anything else as empty', () => {
    expect(normalizeTrustedOrigins(NOTES)).toEqual([NOTES])
    expect(normalizeTrustedOrigins(undefined)).toEqual([])
    expect(normalizeTrustedOrigins({ a: NOTES })).toEqual([])
  })
})

describe('previewFrameSandbox', () => {
  it('keeps the stock sandbox when nothing is trusted (upstream behaviour)', () => {
    expect(previewFrameSandbox(`${NOTES}/page`, [], APP)).toBe('allow-forms allow-scripts')
  })

  it('lets a trusted origin keep its own origin', () => {
    expect(previewFrameSandbox(`${NOTES}/Agents/Some%20Page`, [NOTES], APP)).toBe(
      'allow-forms allow-scripts allow-same-origin allow-popups allow-downloads'
    )
  })

  it('matches the exact origin only', () => {
    for (const url of [
      'http://notes.example.com/',
      'https://notes.example.com:8443/',
      'https://evil.notes.example.com/'
    ]) {
      expect(previewFrameSandbox(url, [NOTES], APP)).toBe(PREVIEW_FRAME_SANDBOX)
    }
  })

  it("never trusts the app's own origin, even when listed", () => {
    expect(previewFrameSandbox(`${APP}/anything`, [APP], APP)).toBe(PREVIEW_FRAME_SANDBOX)
  })

  it('keeps non-http(s) and unparsable URLs sandboxed', () => {
    for (const url of ['about:blank', 'data:text/html,hi', 'blob:https://notes.example.com/x', 'not a url']) {
      expect(previewFrameSandbox(url, [NOTES], APP)).toBe(PREVIEW_FRAME_SANDBOX)
    }
  })
})

describe('mountBrowserPreviewFrame', () => {
  afterEach(() => {
    setPreviewTrustedOriginsFromConfig(undefined)
    document.body.innerHTML = ''
  })

  const mount = (url: string) => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const navigationRef = { current: null as null | { loadURL?: (url: string) => Promise<void> } }
    const onError = vi.fn()

    const cleanup = mountBrowserPreviewFrame({
      host,
      navigationRef,
      onError,
      setCurrentUrl: vi.fn(),
      setLoading: vi.fn(),
      url
    })

    return { cleanup, frame: host.querySelector('iframe')!, navigationRef, onError }
  }

  it('sandboxes per navigation from the configured trusted origins', async () => {
    setPreviewTrustedOriginsFromConfig([NOTES])
    expect($previewTrustedOrigins.get()).toEqual([NOTES])

    const { frame, navigationRef } = mount(`${NOTES}/page`)

    expect(frame.getAttribute('sandbox')).toBe(TRUSTED_PREVIEW_FRAME_SANDBOX)
    expect(frame.referrerPolicy).toBe('no-referrer')

    await navigationRef.current!.loadURL!('https://other.example.com/')
    expect(frame.getAttribute('sandbox')).toBe(PREVIEW_FRAME_SANDBOX)

    await navigationRef.current!.loadURL!(`${NOTES}/again`)
    expect(frame.getAttribute('sandbox')).toBe(TRUSTED_PREVIEW_FRAME_SANDBOX)
  })

  it('re-sandboxes a frame that mounted before the config arrived', () => {
    const setLoading = vi.fn()
    const host = document.createElement('div')
    document.body.appendChild(host)
    const cleanup = mountBrowserPreviewFrame({
      host,
      navigationRef: { current: null },
      onError: vi.fn(),
      setCurrentUrl: vi.fn(),
      setLoading,
      url: `${NOTES}/page`
    })
    const frame = host.querySelector('iframe')!

    expect(frame.getAttribute('sandbox')).toBe(PREVIEW_FRAME_SANDBOX)

    setPreviewTrustedOriginsFromConfig([NOTES])
    expect(frame.getAttribute('sandbox')).toBe(TRUSTED_PREVIEW_FRAME_SANDBOX)
    expect(frame.src).toBe(`${NOTES}/page`)
    expect(setLoading).toHaveBeenCalledWith(true)

    setPreviewTrustedOriginsFromConfig([])
    expect(frame.getAttribute('sandbox')).toBe(PREVIEW_FRAME_SANDBOX)

    cleanup()
    setPreviewTrustedOriginsFromConfig([NOTES])
    expect(frame.getAttribute('sandbox')).toBe(PREVIEW_FRAME_SANDBOX)
  })

  it('keeps the stock sandbox with no config', () => {
    const { frame } = mount(`${NOTES}/page`)

    expect(frame.getAttribute('sandbox')).toBe('allow-forms allow-scripts')
  })

  it("drops trust when a trusted frame lands on the app's own origin", () => {
    setPreviewTrustedOriginsFromConfig([NOTES])
    const { frame, onError } = mount(`${NOTES}/page`)

    // jsdom's frame document is same-origin with the test page, as a trusted
    // page that navigated its frame to the app's origin would be.
    vi.spyOn(frame, 'contentWindow', 'get').mockReturnValue({
      location: { href: `${window.location.origin}/x`, origin: window.location.origin, protocol: 'http:' }
    } as unknown as Window)
    frame.dispatchEvent(new Event('load'))

    expect(frame.getAttribute('sandbox')).toBe(PREVIEW_FRAME_SANDBOX)
    expect(frame.src).toBe('about:blank')
    expect(onError).toHaveBeenCalledWith(`${window.location.origin}/x`)
  })
})
