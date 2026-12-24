// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { renderChatMarkdown } from '../src/renderer/components/claude-chat/markdown'
import { bindSecretBlocks, maskedCode } from '../src/renderer/components/claude-chat/secretBlocks'

afterEach(() => vi.useRealTimers())

it('reveals only the clicked hostname as text, then clears it on timeout, blur, toggle or teardown', async () => {
  vi.useFakeTimers()
  const root = document.createElement('div')
  const url = 'https://[secret scripts-env.NEW_DOMAIN]/login'
  root.innerHTML = renderChatMarkdown(url + '\n\n[login](' + url + ')')
  const reveal = vi.fn(async () => 'example.test')
  const dispose = bindSecretBlocks(root, reveal, vi.fn())
  const buttons = root.querySelectorAll('button')
  expect(buttons.length).toBe(2)
  expect(root.querySelector('a')).toBeNull()
  expect(reveal).not.toHaveBeenCalled()
  for (const hide of [() => vi.advanceTimersByTime(15000), () => window.dispatchEvent(new Event('blur')), () => buttons[0].click(), dispose]) {
    buttons[0].click()
    await vi.advanceTimersByTimeAsync(0)
    expect(reveal).toHaveBeenCalledWith('scripts-env.NEW_DOMAIN')
    expect(root.firstElementChild?.textContent).toBe('https://example.test/login')
    expect(buttons[1].textContent).not.toContain('example.test')
    hide()
    expect(root.innerHTML).not.toContain('example.test')
  }
})

it('keeps code actions masked and discards late results', async () => {
  const root = document.createElement('div')
  root.innerHTML = renderChatMarkdown('```bash\necho [secret KEY]\n```')
  const dispose = bindSecretBlocks(root, async () => '<img src=x>', vi.fn())
  const button = root.querySelector<HTMLButtonElement>('pre button')!
  button.click()
  await vi.waitFor(() => expect(button.textContent).toBe('<img src=x>'))
  expect(root.querySelector('img')).toBeNull()
  expect(maskedCode(root.querySelector('pre')!)).toBe('echo [secret KEY]')
  button.click()
  button.click()
  dispose()
  await Promise.resolve()
  await Promise.resolve()
  expect(button.textContent).toBe('[secret KEY]')
})
