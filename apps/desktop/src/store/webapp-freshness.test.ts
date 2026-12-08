import { afterEach, describe, expect, it, vi } from 'vitest'

import { entryScriptOf, watchWebappFreshness } from './webapp-freshness'

const page = (entry: string) =>
  `<!doctype html><html><head><script>/* boot */</script><script type="module" crossorigin src="${entry}"></script></head></html>`

function fakeDoc() {
  const listeners = new Set<() => void>()

  return {
    doc: {
      addEventListener: (_: string, fn: () => void) => void listeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => void listeners.delete(fn),
      visibilityState: 'visible' as DocumentVisibilityState
    },
    show: () => listeners.forEach(fn => fn())
  }
}

const BASE = 'https://r2.example/'

describe('Webapp freshness', () => {
  afterEach(() => vi.useRealTimers())

  it('reads the entry module a built index.html loads', () => {
    expect(entryScriptOf(page('./assets/index-DE1HiDeP.js'))).toBe('./assets/index-DE1HiDeP.js')
    expect(entryScriptOf('<html></html>')).toBeNull()
  })

  it('a tab open across a deploy is offered the new build once, when it comes back into view', async () => {
    let served = page('./assets/index-OLD.js')
    const onNewer = vi.fn()
    const { doc, show } = fakeDoc()

    watchWebappFreshness({
      base: BASE,
      doc,
      fetchIndex: async () => served,
      loaded: './assets/index-OLD.js',
      onNewer
    })

    show()
    await Promise.resolve()
    expect(onNewer).not.toHaveBeenCalled()

    served = page('./assets/index-NEW.js')
    show()
    await vi.waitFor(() => expect(onNewer).toHaveBeenCalledTimes(1))
    show()
    await Promise.resolve()
    expect(onNewer).toHaveBeenCalledTimes(1)
  })

  it('also notices on a timer, and treats the same module spelled differently as the same build', async () => {
    vi.useFakeTimers()
    let served = page('/assets/index-A.js')
    const onNewer = vi.fn()
    const { doc } = fakeDoc()

    watchWebappFreshness({
      base: BASE,
      doc,
      fetchIndex: async () => served,
      intervalMs: 1_000,
      loaded: './assets/index-A.js',
      onNewer
    })

    await vi.advanceTimersByTimeAsync(1_000)
    expect(onNewer).not.toHaveBeenCalled()

    served = page('./assets/index-B.js')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onNewer).toHaveBeenCalledTimes(1)
  })

  it('an unreadable index (signed out, offline) is never taken for a new build', async () => {
    vi.useFakeTimers()
    const onNewer = vi.fn()
    const { doc } = fakeDoc()

    watchWebappFreshness({
      base: BASE,
      doc,
      fetchIndex: async () => null,
      intervalMs: 1_000,
      loaded: './assets/index-A.js',
      onNewer
    })
    await vi.advanceTimersByTimeAsync(5_000)

    expect(onNewer).not.toHaveBeenCalled()
  })
})
