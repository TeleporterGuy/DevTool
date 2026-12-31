// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { cleanup, render, waitFor, screen, fireEvent } from '@testing-library/react'
import BrowserTab from '../src/renderer/components/BrowserTab'

void React

vi.mock('../src/renderer/context/AppContext', () => ({
  useApp: () => ({
    updateTabUrl: vi.fn(),
    browserZoomFactor: 1,
    markTaskInteracted: vi.fn(),
    addTab: vi.fn(),
    setActiveTab: vi.fn()
  })
}))

const base = { tabId: 't1', initialUrl: 'https://example.com/', projectId: 'p1', taskId: 'k1', pane: 'left' as const }

beforeEach(() => {
  ;(window as any).api = {
    sshStatus: vi.fn().mockResolvedValue('connected'),
    socksProxyStatus: vi.fn().mockResolvedValue({ enabled: true, port: 1080 }),
    socksProxyEnable: vi.fn().mockResolvedValue(undefined),
    onSocksProxyStatusChanged: vi.fn(() => () => {})
  }
})

afterEach(() => {
  cleanup()
})

describe('BrowserTab lazy webview', () => {
  it('does not mount the webview until first shown, then keeps it mounted', () => {
    const { container, rerender } = render(<BrowserTab {...base} visible={false} />)
    expect(container.querySelector('webview')).toBeNull()

    rerender(<BrowserTab {...base} visible />)
    const webview = container.querySelector('webview')
    expect(webview?.getAttribute('src')).toBe('https://example.com/')

    rerender(<BrowserTab {...base} visible={false} />)
    expect(container.querySelector('webview')).toBe(webview)
  })

  it('isolates standalone pages and publishes only after an explicit click', async () => {
    const url = 'devtool-artifact://local-' + 'a'.repeat(48) + '/'
    const artifact = { chatTabId: 'chat', url, title: 'Settings' }
    const origin = 'https://test.example'
    const status = { authorized: true, origin, shares: [] }
    const share = { mode: 'view', url: origin + '/s/example#key', expiresAt: Date.now() + 100000 }
    const publish = vi.fn().mockResolvedValue({ ...status, shares: [share] })
    const preview = vi.fn().mockResolvedValue(url)
    Object.assign(window.api, {
      chatArtifactManifest: vi.fn().mockResolvedValue(['']),
      chatArtifactFile: vi.fn().mockResolvedValue({ path: '', data: 'YWJj' }),
      artifactPreviewLoad: preview,
      artifactPublisher: vi.fn().mockResolvedValue(status),
      artifactPublish: publish
    })
    const { container } = render(<BrowserTab {...base} artifact={artifact} visible />)
    const button = await screen.findByRole('button', { name: 'Share' })
    const view = container.querySelector('webview')!
    expect(view.getAttribute('src')).toBe(url)
    expect(view.getAttribute('partition')).toBe('standalone-artifacts')
    const image = 'data:image/png;base64,abc'
    Object.assign(view, { capturePage: vi.fn().mockResolvedValue({ toDataURL: () => image }) })
    fireEvent.click(button)
    await screen.findByText(origin)
    expect(publish).not.toHaveBeenCalled()
    // A standalone page can be shared as a picture or live, so nothing goes out until one is picked.
    const create = screen.getByRole('button', { name: 'Create encrypted link' })
    expect(create).toHaveProperty('disabled', true)
    fireEvent.click(create)
    expect(publish).not.toHaveBeenCalled()
    fireEvent.change(screen.getByRole('combobox', { name: 'Sharing mode' }), { target: { value: 'view' } })
    fireEvent.click(create)
    expect(await screen.findByDisplayValue(share.url)).toBeTruthy()
    expect(publish).toHaveBeenCalledWith(url, { title: 'Settings', origin, mode: 'view', image, choices: [] })
  })

  it('mounts at once when it starts visible', () => {
    const { container } = render(<BrowserTab {...base} visible />)
    expect(container.querySelector('webview')).not.toBeNull()
  })

  it('reload requests before first view are a no-op', () => {
    render(<BrowserTab {...base} visible={false} />)
    expect(() => window.dispatchEvent(new CustomEvent('reload-browser-tab', { detail: { tabId: 't1' } }))).not.toThrow()
  })

  it('does not touch the SSH proxy for a remote tab until first shown', async () => {
    const sshConfig = { host: 'h', user: 'u' } as any
    const { container, rerender } = render(<BrowserTab {...base} visible={false} sshConfig={sshConfig} />)
    await new Promise(r => setTimeout(r, 0))
    expect((window as any).api.sshStatus).not.toHaveBeenCalled()
    expect(container.querySelector('webview')).toBeNull()

    rerender(<BrowserTab {...base} visible sshConfig={sshConfig} />)
    await waitFor(() => expect(container.querySelector('webview')).not.toBeNull())
    expect((window as any).api.sshStatus).toHaveBeenCalledWith('p1')
  })
})
