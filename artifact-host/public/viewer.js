import { openSnapshot, sealReply } from './crypto.js'

const find = selector => document.querySelector(selector)
const id = location.pathname.slice(3)
const path = '/api/shares/' + id
const secret = location.hash.slice(1)
const title = find('h1')

async function open() {
  const response = await fetch(path, { redirect: 'error' })
  if (!response.ok) throw new Error('Unavailable')
  const mode = response.headers.get('X-Artifact-Mode')
  const snapshot = await openSnapshot(id, mode, secret, new Uint8Array(await response.arrayBuffer()))
  title.textContent = snapshot.title
  find('#mode').textContent = { view: 'View only', interactive: 'Interactive', feedback: 'Feedback open' }[mode]
  if (mode === 'view') {
    const image = new Image()
    image.alt = snapshot.title
    if (!snapshot.image.startsWith('data:image/png;base64,')) throw new Error('Invalid image')
    image.src = snapshot.image
    find('#canvas').append(image)
    return
  }
  const frame = document.createElement('iframe')
  frame.title = snapshot.title
  frame.sandbox = 'allow-scripts'
  frame.referrerPolicy = 'no-referrer'
  frame.addEventListener('load', () => {
    const bridge = '<script>window.devtool={select(label,group){if(typeof label==="string")parent.postMessage({label,group},"*")}}</script>'
    const html = /^\s*<!doctype[^>]*>/i.test(snapshot.html)
      ? snapshot.html.replace(/^(\s*<!doctype[^>]*>)/i, '$1' + bridge)
      : '<!doctype html>' + bridge + snapshot.html
    frame.contentWindow.postMessage(html, '*')
  }, { once: true })
  frame.src = '/frame.html'
  find('#canvas').append(frame)
  if (mode !== 'feedback') return
  const { feedback } = snapshot
  const vote = find('#vote')
  for (const choice of feedback.choices ?? []) find('#choices').append(new Option(choice, choice))
  window.addEventListener('message', event => {
    if (event.source === frame.contentWindow && event.origin === 'null' && typeof event.data?.label === 'string') {
      vote.value = event.data.label.slice(0, 160)
    }
  })
  find('aside').hidden = false
  const status = find('[role=status]')
  find('form').addEventListener('submit', async event => {
    event.preventDefault()
    const reply = { name: find('#name').value.trim(), vote: vote.value.trim(), comment: find('#comment').value.trim() }
    if (!reply.vote && !reply.comment) { status.textContent = 'Choose an option or leave a comment.'; return }
    find('button').disabled = true
    try {
      const { encapsulate } = await import('./kem.js')
      const body = await sealReply(id, feedback, reply, encapsulate)
      const sent = await fetch(path + '/feedback', {
        method: 'POST', redirect: 'error', body, headers: { Authorization: 'Bearer ' + feedback.write }
      })
      if (!sent.ok) throw new Error('Rejected')
      status.textContent = 'Thank you. Your feedback has been sent.'
      find('form').hidden = true
    } catch {
      find('button').disabled = false
      status.textContent = 'Could not send feedback. Check your connection or ask the publisher if feedback is still open.'
    }
  })
}
open().catch(() => { title.textContent = 'Could not open artifact. Check the full link or ask the publisher for a new one.' })
