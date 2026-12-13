import { BrowserWindow, screen } from 'electron'
import { join } from 'node:path'

/** Standalone, sandboxed viewer with no access to the workspace preload. */
export async function openImageViewer(owner: BrowserWindow, url: string): Promise<void> {
  const { workArea } = screen.getDisplayMatching(owner.getBounds())
  const viewer = new BrowserWindow({
    ...workArea,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#141416',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  const close = (): void => viewer.destroy()
  owner.once('closed', close)
  viewer.once('closed', () => owner.removeListener('closed', close))
  viewer.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (input.key === 'Escape' || ((input.meta || input.control) && input.code === 'KeyW')) {
      event.preventDefault()
      viewer.close()
    }
  })
  try {
    await viewer.loadFile(join(__dirname, 'image-viewer.html'))
    // Keep multi-megabyte data URLs out of navigation history and URL length limits.
    await viewer.webContents.executeJavaScript(`void (document.querySelector('img').src = ${JSON.stringify(url)})`)
    viewer.show()
  } catch (error) {
    if (viewer.isDestroyed()) return
    viewer.destroy()
    throw error
  }
}
