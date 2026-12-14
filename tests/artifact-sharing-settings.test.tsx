// @vitest-environment jsdom
import React from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import ArtifactSharingSettings from '../src/renderer/components/settings/ArtifactSharingSettings'

void React
const origin = 'https://artifacts.example.org'
const connected = { origin, authorized: true, shares: [] }

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('connects without an open preview and clears the invitation after redemption', async () => {
  const artifactPublisher = vi.fn().mockResolvedValue({ origin: '', authorized: false, shares: [] })
  const artifactRedeem = vi.fn().mockResolvedValue(connected)
  vi.stubGlobal('api', { artifactPublisher, artifactRedeem })
  render(<ArtifactSharingSettings />)
  const host = await screen.findByLabelText('Artifact host')
  expect(artifactPublisher).toHaveBeenCalledWith(undefined)
  const invite = screen.getByLabelText('Invitation code')
  expect(invite.getAttribute('type')).toBe('password')
  fireEvent.change(host, { target: { value: origin } })
  fireEvent.change(invite, { target: { value: 'invite' } })
  fireEvent.click(screen.getByText('Connect host'))
  await screen.findByText(origin)
  expect(artifactRedeem).toHaveBeenCalledWith(undefined, origin, 'invite')
  fireEvent.click(screen.getByText('Change host'))
  expect((screen.getByLabelText('Invitation code') as HTMLInputElement).value).toBe('')
})

it('keeps the saved host after a failed change and cancellation', async () => {
  vi.stubGlobal('api', {
    artifactPublisher: vi.fn().mockResolvedValue(connected),
    artifactRedeem: vi.fn().mockRejectedValue(new Error('Invalid invitation code.'))
  })
  render(<ArtifactSharingSettings />)
  fireEvent.click(await screen.findByText('Change host'))
  fireEvent.change(screen.getByLabelText('Artifact host'), { target: { value: 'https://other.example.org' } })
  fireEvent.click(screen.getByText('Connect host'))
  expect((await screen.findByRole('alert')).textContent).toBe('Invalid invitation code.')
  fireEvent.click(screen.getByText('Keep current host'))
  expect(screen.queryByRole('alert')).toBeNull()
  screen.getByText(origin)
  fireEvent.click(screen.getByText('Change host'))
  expect((screen.getByLabelText('Artifact host') as HTMLInputElement).value).toBe(origin)
})
