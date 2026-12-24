/** Only local screenshots and comparison pages. Never send these to openExternal. */
export function chatFileLink(href: string): { url: URL; mime: string | null } | null {
  if (!/^(?:file:\/\/)?\/(?!\/)/i.test(href) || /[\\\x00-\x1f]/.test(href)) return null
  try {
    const url = new URL(href, 'file:///')
    const path = decodeURIComponent(url.pathname)
    if (url.protocol !== 'file:' || url.host || /^\/\//.test(path) || /[\\\x00-\x1f]/.test(path)) return null
    const ext = path.split('.').pop()?.toLowerCase()
    switch (ext) {
      case 'jpg':
      case 'jpeg': return { url, mime: 'image/jpeg' }
      case 'png':
      case 'gif':
      case 'webp': return { url, mime: 'image/' + ext }
      case 'html':
      case 'htm': return { url, mime: null }
      default: return null
    }
  } catch {
    return null
  }
}
