import { expect, it, vi } from 'vitest'
import { registerWindowHandlers, type WindowDeps, type WindowIpcContext } from '../src/main/ipc/window'
import type { IpcRegistrar } from '../src/main/ipc/registrar'
import { openImageViewer } from '../src/main/image-viewer'

vi.mock('electron', () => ({}))
vi.mock('../src/main/image-viewer', () => ({ openImageViewer: vi.fn() }))

it('uses the pinned server and never falls back to local files on a stale or failed route', async () => {
  let open!: (ctx: WindowIpcContext, tabId: string, href: string, serverId?: string) => Promise<void>
  const ipc = {
    handle(channel: string, _schema: unknown, handler: typeof open) {
      if (channel === 'open-chat-file') open = handler
    }
  } as IpcRegistrar<WindowIpcContext>
  const screenshotChunk = vi.fn().mockResolvedValueOnce({ data: 'iVBORw0KGgo=', size: 8, version: 'v1' })
    .mockRejectedValue(new Error('offline'))
  const chatHost = vi.fn().mockReturnValue('remote')
  registerWindowHandlers(ipc, { chatHost, screenshotChunk } as unknown as WindowDeps)
  const ctx = { clientId: 'win:1', window: {} } as WindowIpcContext
  const href = 'file:///tmp/shot.png'
  await open(ctx, 'tab', href, 'remote')
  expect(chatHost).toHaveBeenCalledWith('tab')
  expect(screenshotChunk).toHaveBeenCalledWith('remote', 'win:1', href, 0)
  expect(openImageViewer).toHaveBeenCalledWith(ctx.window, 'data:image/png;base64,iVBORw0KGgo=')
  await expect(open(ctx, 'tab', href, 'remote')).rejects.toThrow('offline')
  await expect(open(ctx, 'tab', href)).rejects.toThrow('Chat host changed')
  await expect(open(ctx, 'tab', 'file:///tmp/page.html', 'remote')).rejects.toThrow('Only screenshots')
  chatHost.mockReturnValue('local')
  await expect(open(ctx, 'tab', href, 'remote')).rejects.toThrow('Chat host changed')
  expect(screenshotChunk).toHaveBeenCalledTimes(2)
  expect(openImageViewer).toHaveBeenCalledTimes(1)
})
