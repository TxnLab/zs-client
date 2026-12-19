import { describe, expect, it, vi } from 'vitest'

import { notifyConnectionChanged, onConnectionChanged } from './connectors-events.ts'

describe('connection-changed notices', () => {
  it('reach this tab by default, and only other tabs with thisTab: false', () => {
    const post = vi.spyOn(BroadcastChannel.prototype, 'postMessage')
    const seen = vi.fn()
    const off = onConnectionChanged(seen)
    notifyConnectionChanged('folder')
    expect(seen).toHaveBeenCalledWith('folder')
    seen.mockClear()
    post.mockClear()
    notifyConnectionChanged('folder', { thisTab: false })
    expect(seen).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledWith({ vendorId: 'folder' })
    off()
    post.mockRestore()
  })
})
