// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { codexHistoryRows, codexItemRows } from '../src/main/agent-chat/codex-translate'
import Timeline from '../src/renderer/components/claude-chat/Timeline'
import { emptyChatState, reduceChat, RESULT_IMAGE_CHARS } from '../src/shared/claude-chat'

void React
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const generation = { type: 'imageGeneration', id: 'g', status: 'completed', result: 'iVBORw0KGgo=', savedPath: '/image.png' }

describe('Codex generated images', () => {
  it('updates the live row in place and shows the preview while busy', () => {
    let state = emptyChatState()
    for (const raw of [{ ...generation, status: 'in_progress', result: '' }, generation]) {
      state = reduceChat(state, { t: 'item', item: codexItemRows(raw)[0] })
    }
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ status: 'done', input: {}, result: '/image.png' })
    const { container } = render(<Timeline items={state.items} busy compacting={false} waiting={false} onOpenLink={() => {}} folded />)
    expect(container.querySelector('img')?.src).toBe('data:image/png;base64,' + generation.result)
  })

  it.each([false, true])('restores clickable previews beside the answer (folded %s)', (folded) => {
    const items = codexHistoryRows([{ items: [
      generation, { ...generation, id: 'g2', result: 'QUJD' }, { ...generation, id: 'g3' },
      { type: 'agentMessage', id: 'a', text: 'Which design?' }
    ] }])
    const { container } = render(<Timeline items={items} busy={false} compacting={false} waiting={false} onOpenLink={() => {}} folded={folded} />)
    expect(container.textContent).toContain('Which design?')
    expect(container.querySelectorAll('img')).toHaveLength(3)
    if (folded) {
      fireEvent.click(container.querySelector('button')!)
      expect(container.querySelectorAll('img')).toHaveLength(3)
    }
    fireEvent.click(screen.getAllByTitle('Show preview')[1])
    expect(container.querySelectorAll('img')).toHaveLength(4)
    const openImage = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('api', { openImage })
    fireEvent.click(screen.getByText('Open at 100%'))
    expect(openImage).toHaveBeenCalledWith('data:image/png;base64,QUJD')
  })

  it('falls back to the saved path for file-only or oversized results and skips failed previews', () => {
    for (const result of [undefined, 'A'.repeat(RESULT_IMAGE_CHARS + 1)]) {
      expect(codexItemRows({ ...generation, result })[0]).toMatchObject({ kind: 'notice', text: 'Generated image saved to /image.png' })
    }
    const [failed] = codexItemRows({ ...generation, status: 'failed' })
    expect(failed).toMatchObject({ status: 'error' })
    expect(failed).not.toHaveProperty('images')
  })
})
