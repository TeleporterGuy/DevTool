// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ConfirmHost from '../src/renderer/components/ConfirmHost'
import { ShareArtifact } from '../src/renderer/components/ShareArtifact'
import { projectSnapshot } from '../src/renderer/components/projectSnapshot'

void React
const artifact = { url: 'http://127.0.0.1:12345/', chatTabId: 'chat', title: 'Preview' }
const source = JSON.stringify([artifact.chatTabId, artifact.url])
const status = { origin: 'https://share.example', authorized: true, shares: [] }
const link = status.origin + '/s/example'
const html = '<!doctype html><img src="data:image/png;base64,abc"><script>scrollTo(0,100)</script>'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function openShare(ready = true) {
  const api = {
    artifactPublisher: vi.fn().mockResolvedValue({ ...status, shares: [{ url: link, mode: 'view', expiresAt: Date.now() + 60000 }] }),
    artifactPublish: vi.fn().mockResolvedValue(status),
    artifactRevoke: vi.fn().mockResolvedValue(status)
  }
  vi.stubGlobal('api', api)
  const capture = vi.fn().mockResolvedValue('png')
  const snapshot = vi.fn().mockResolvedValue(html)
  render(<><ConfirmHost /><ShareArtifact {...{ artifact, ready, capture, snapshot }} close={vi.fn()} /></>)
  return { ...api, capture, snapshot }
}

it('keeps revoke reachable above Share even when the preview is offline', async () => {
  const { artifactRevoke } = openShare(false)
  const revoke = await screen.findByText('Revoke')
  fireEvent.click(revoke)
  const confirm = screen.getByTestId('confirm-ok')
  expect(confirm.closest('[inert]')).toBeNull()
  expect(revoke.closest('[inert]')).toBeTruthy()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(artifactRevoke).not.toHaveBeenCalled()
  expect(revoke.closest('[inert]')).toBeNull()
  fireEvent.click(revoke)
  fireEvent.click(screen.getByTestId('confirm-ok'))
  await waitFor(() => expect(screen.queryByText('Revoke')).toBeNull())
  expect(artifactRevoke).toHaveBeenCalledWith(source, link)
  expect(screen.getByText('Done').closest('[inert]')).toBeNull()
})

it.each(['interactive', 'feedback', 'view'])('requires an explicit choice and publishes only the selected %s payload', async mode => {
  const { artifactPublish, capture, snapshot } = openShare()
  const select = await screen.findByLabelText('Sharing mode')
  const submit = screen.getByText('Create encrypted link') as HTMLButtonElement
  expect(submit.disabled).toBe(true)
  fireEvent.change(select, { target: { value: mode } })
  fireEvent.click(submit)
  await waitFor(() => expect(artifactPublish).toHaveBeenCalledWith(source, expect.objectContaining({
    mode, projectHtml: mode === 'view' ? undefined : html, image: mode === 'view' ? 'png' : undefined
  })))
  expect(capture).toHaveBeenCalledTimes(mode === 'view' ? 1 : 0)
  expect(snapshot).toHaveBeenCalledTimes(mode === 'view' ? 0 : 1)
})

it('preserves original markup, rejects separate files and checks navigation before reading', async () => {
  const executeJavaScript = vi.fn().mockResolvedValueOnce(html).mockResolvedValueOnce('<script src="/main.js"></script>')
  const view = { getURL: () => artifact.url, executeJavaScript } as unknown as Electron.WebviewTag
  await expect(projectSnapshot(view, artifact.url)).resolves.toBe(html)
  await expect(projectSnapshot(view, artifact.url)).rejects.toThrow('separate files')
  await expect(projectSnapshot(view, artifact.url + 'other')).rejects.toThrow('original project preview')
  expect(executeJavaScript).toHaveBeenCalledTimes(2)
})
