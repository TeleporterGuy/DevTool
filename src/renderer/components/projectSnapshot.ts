import { isProjectPreview } from '../../shared/artifact-preview'

// Read the original markup in the guest session (including its project proxy).
// Serializing the live DOM would capture transient state and run scripts twice.
export async function projectSnapshot(view: Electron.WebviewTag | null, url: string): Promise<string> {
  if (!view || !isProjectPreview(url) || view.getURL() !== url) throw new Error('Return to the original project preview before sharing.')
  const html: unknown = await view.executeJavaScript(`(async () => {
    if (location.href !== ${JSON.stringify(url)}) return
    const response = await fetch(location.href, {
      mode: 'same-origin', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(15000)
    })
    if (response.ok && response.headers.get('content-type')?.startsWith('text/html')) return response.text()
  })()`)
  if (typeof html !== 'string' || !html.trim() || view.getURL() !== url) throw new Error('Could not read the HTML from the original preview.')
  if (html.length > 20 * 1024 * 1024) throw new Error('Artifact exceeds the 20 MiB sharing limit.')

  // Keep the markup inert. Catch common multi-file sites before publishing a broken link.
  const template = document.createElement('template')
  template.innerHTML = html
  const files = template.content.querySelectorAll('img[src], video[src], audio[src], source[src], link[rel~="stylesheet"][href]')
  if (template.content.querySelector('script[src], iframe[src]') ||
      Array.from(files).some(el => !/^data:/i.test(el.getAttribute('src') ?? el.getAttribute('href') ?? ''))) {
    throw new Error('This preview uses separate files. Embed scripts, styles and images in one HTML page or share a screenshot.')
  }
  return html
}
