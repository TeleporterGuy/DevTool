// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import MaskedRunDialog from '../src/renderer/components/claude-chat/MaskedRunDialog'
import { bindSecretBlocks } from '../src/renderer/components/claude-chat/secretBlocks'

void React
afterEach(cleanup)

it('shows the full command as inert text and keeps reveal and cancel separate from execution', async () => {
  // jsdom does not implement the modal dialog methods.
  HTMLDialogElement.prototype.showModal = vi.fn()
  HTMLDialogElement.prototype.close = vi.fn()
  const onRun = vi.fn()
  const onCancel = vi.fn()
  const command = 'example "<img src=x>" [secret env.REGION]'
  const { container } = render(<MaskedRunDialog command={command} onRun={onRun} onCancel={onCancel} />)
  const dispose = bindSecretBlocks(container, async () => 'example-region', vi.fn())
  expect(container.querySelector('pre')?.textContent).toBe(command)
  expect(container.querySelector('img')).toBeNull()
  fireEvent.click(screen.getByLabelText('Reveal env.REGION'))
  await screen.findByText('example-region')
  fireEvent.click(screen.getByText('Cancel'))
  expect(onCancel).toHaveBeenCalledOnce()
  expect(onRun).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Run once'))
  expect(onRun).toHaveBeenCalledOnce()
  dispose()
})
