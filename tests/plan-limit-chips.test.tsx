// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PlanAccount } from '../src/shared/plan-limits'

void React

const account: PlanAccount = {
  email: 'me@example.com', plan: 'max', readAt: 0, hosts: ['This Mac'],
  fiveHour: { utilization: 44 }, sevenDay: { utilization: 43 },
  models: [{ name: 'Fable', utilization: 22, resetsAt: '2999-01-01T00:00:00Z' }]
}

const codex: PlanAccount = {
  agent: 'codex', email: 'me@example.com', plan: 'plus', readAt: 0, hosts: ['This Mac', 'hetzner'],
  sevenDay: { utilization: 81, resetsAt: '2999-01-01T00:00:00Z' }
}

let accounts: PlanAccount[] = [account]
vi.mock('../src/renderer/planLimits', () => ({ usePlanLimits: () => accounts }))

afterEach(cleanup)

describe('PlanLimitChips', () => {
  it("shows each per-model weekly window (Fable) beside the 5-hour and weekly ones", async () => {
    const { default: PlanLimitChips } = await import('../src/renderer/components/desk/PlanLimitChips')
    render(<PlanLimitChips />)
    const chip = screen.getByTestId('desk-status-plan')
    expect(chip.getAttribute('aria-label')).toContain('Fable weekly limit 22% used')
    fireEvent.mouseEnter(chip)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('5-hour limit')
    expect(tip.textContent).toContain('Weekly limit')
    expect(tip.textContent).toContain('Weekly · Fable22% used')
  })

  it('shows Vibe\'s plan with its month, and the week only where the plan has one', async () => {
    const vibe: PlanAccount = { agent: 'vibe', email: 'me@example.com', plan: 'Free', readAt: 0, hosts: ['This Mac'], month: { utilization: 12, resetsAt: '2999-01-13T00:00:00Z' } }
    accounts = [vibe]
    const { default: PlanLimitChips } = await import('../src/renderer/components/desk/PlanLimitChips')
    const { unmount } = render(<PlanLimitChips />)
    const chip = screen.getByTestId('desk-status-plan-vibe')
    expect(chip.textContent).toBe('Vibe12%')
    expect(chip.getAttribute('aria-label')).toBe('Vibe plan limits. me@example.com: monthly limit 12% used')
    fireEvent.mouseEnter(chip)
    expect(screen.getByRole('tooltip').textContent).toContain('Monthly limit12% used')
    expect(screen.getByRole('tooltip').textContent).not.toContain('Weekly')
    unmount()
    accounts = [{ ...vibe, sevenDay: { utilization: 60 } }]
    render(<PlanLimitChips />)
    expect(screen.getByTestId('desk-status-plan-vibe').textContent).toBe('Vibe60%')
    accounts = [account]
  })

  it('shows a Codex chip beside Claude\'s for the ChatGPT logins, with its own details', async () => {
    accounts = [account, codex]
    const { default: PlanLimitChips } = await import('../src/renderer/components/desk/PlanLimitChips')
    render(<PlanLimitChips />)
    const chip = screen.getByTestId('desk-status-plan-codex')
    expect(chip.textContent).toContain('Codex')
    expect(chip.textContent).toContain('81%')
    expect(chip.getAttribute('aria-label')).toBe('Codex plan limits. me@example.com: weekly limit 81% used')
    expect(screen.getByTestId('desk-status-plan').textContent).toContain('44%')
    fireEvent.mouseEnter(chip)
    const tip = screen.getByRole('tooltip')
    expect(tip.textContent).toContain('plus')
    expect(tip.textContent).toContain('Weekly limit81% used')
    expect(tip.textContent).toContain('Used by This Mac, hetzner')
    expect(tip.textContent).not.toContain('Fable')
  })

  it('shows only the Codex chip when no Claude login is known', async () => {
    accounts = [codex]
    const { default: PlanLimitChips } = await import('../src/renderer/components/desk/PlanLimitChips')
    render(<PlanLimitChips />)
    expect(screen.queryByTestId('desk-status-plan')).toBeNull()
    expect(screen.getByTestId('desk-status-plan-codex')).toBeTruthy()
  })
})
