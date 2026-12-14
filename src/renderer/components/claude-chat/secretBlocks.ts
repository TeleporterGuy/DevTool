const stamp = crypto.randomUUID()
const attr = 'data-chat-secret'

// Protect placeholders from Markdown link parsing and syntax highlighting.
// No plaintext is embedded in HTML, including titles and link destinations.
export function renderMasked(text: string, render: (source: string) => string): string {
  if (!text.includes('[secret ')) return render(text)
  const names: string[] = []
  const prefix = 'dtsecret' + crypto.randomUUID().replaceAll('-', '')
  const source = text.replace(/\[secret ([\w.-]+)\]/g, (_, name) => prefix + names.push(name) + 'end')
  if (!names.length) return render(text)
  const template = document.createElement('template')
  template.innerHTML = render(source)
  const root = template.content
  // A masked URL is text, never an actionable placeholder or a request.
  for (const el of root.querySelectorAll('a, img')) {
    const url = el.getAttribute('href') || el.getAttribute('src') || ''
    if (url.includes(prefix)) el.replaceWith(document.createTextNode(url))
    else if (el.textContent?.includes(prefix)) el.replaceWith(...Array.from(el.childNodes))
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Node[] = []
  while (walker.nextNode()) if (walker.currentNode.nodeValue?.includes(prefix)) nodes.push(walker.currentNode)
  for (const node of nodes) {
    const parts = node.nodeValue!.split(new RegExp(prefix + '(\\d+)end', 'g'))
    const fragment = document.createDocumentFragment()
    parts.forEach((part, i) => {
      if (!(i % 2)) return fragment.append(part)
      const name = names[Number(part) - 1]
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute(attr, stamp)
      button.dataset.name = name
      mask(button)
      fragment.append(button)
    })
    node.parentNode?.replaceChild(fragment, node)
  }
  return template.innerHTML
}

function mask(button: HTMLButtonElement): void {
  button.textContent = '[secret ' + button.dataset.name + ']'
  button.title = 'Reveal ' + button.dataset.name
  button.setAttribute('aria-label', button.title)
  button.setAttribute('aria-pressed', 'false')
}

// Keep code actions independent of the temporary display, especially Run.
export function maskedCode(pre: Element): string {
  if (!pre.querySelector('[' + attr + ']')) return pre.textContent ?? ''
  const copy = pre.cloneNode(true) as Element
  copy.querySelectorAll<HTMLButtonElement>('button[' + attr + ']').forEach(mask)
  return copy.textContent ?? ''
}

export function bindSecretBlocks(root: HTMLElement, reveal: (name: string) => Promise<string | null>, unavailable: () => void): () => void {
  let active: HTMLButtonElement | undefined
  let timer: number | undefined
  let generation = 0
  function hide(): void {
    generation++
    window.clearTimeout(timer)
    if (active) mask(active)
    active = undefined
  }
  async function click(event: MouseEvent): Promise<void> {
    const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button[' + attr + ']') : null
    if (!button || button.getAttribute(attr) !== stamp) return
    event.preventDefault()
    event.stopPropagation()
    const toggleOff = active === button
    hide()
    if (toggleOff) return
    active = button
    const request = generation
    const value = await reveal(button.dataset.name!).catch(() => null)
    if (request !== generation || !root.contains(button)) return
    if (!value) {
      hide()
      unavailable()
      return
    }
    button.textContent = value
    button.title = 'Hide ' + button.dataset.name
    button.setAttribute('aria-label', button.title + ', ' + value)
    button.setAttribute('aria-pressed', 'true')
    timer = window.setTimeout(hide, 15000)
  }
  root.addEventListener('click', click, true)
  window.addEventListener('blur', hide)
  document.addEventListener('visibilitychange', hide)
  return () => {
    hide()
    root.removeEventListener('click', click, true)
    window.removeEventListener('blur', hide)
    document.removeEventListener('visibilitychange', hide)
  }
}
