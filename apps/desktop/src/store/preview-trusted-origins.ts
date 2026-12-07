/**
 * `webapp.preview_trusted_origins` — origins whose pages the browser-hosted
 * Desktop's URL preview runs as themselves (cookies, storage, service
 * workers) instead of in an opaque sandbox. Empty by default: every URL gets
 * the stock opaque sandbox. See `previewFrameSandbox` for how it is used.
 */

import { atom } from 'nanostores'

export const $previewTrustedOrigins = atom<readonly string[]>([])

/** The serialized origins (`https://host[:port]`) of the http(s) entries;
 *  anything else (paths are ignored, other schemes and junk are dropped). */
export function normalizeTrustedOrigins(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : typeof value === 'string' ? [value] : []
  const origins = new Set<string>()

  for (const entry of entries) {
    if (typeof entry !== 'string') {
      continue
    }

    try {
      const url = new URL(entry.trim())

      if (url.protocol === 'https:' || url.protocol === 'http:') {
        origins.add(url.origin)
      }
    } catch {
      // not a URL: ignore
    }
  }

  return [...origins]
}

export function setPreviewTrustedOriginsFromConfig(value: unknown): void {
  $previewTrustedOrigins.set(normalizeTrustedOrigins(value))
}
