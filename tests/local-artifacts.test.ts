import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { LocalArtifacts } from '../src/main/local-artifacts'
import { codexItemRows } from '../src/main/agent-chat/codex-translate'
import { chatArtifacts } from '../src/shared/claude-chat'
import { isLocalArtifact } from '../src/shared/artifact-preview'
import { selectionFromMessage, artifactPrompt } from '../src/renderer/components/artifactSelections'

describe('DevTool previews', () => {
  it('updates one page per chat and title, surviving restarts and rejecting traversal', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dt-preview-'))
    try {
      const store = new LocalArtifacts(dir)
      const args = { title: '../Settings', html: '<p>Draft</p>' }
      const page = await store.create('a', args)
      expect(isLocalArtifact(page.url)).toBe(true)
      expect(await store.create('a', { ...args, html: 'new' })).toEqual(page)
      expect((await store.create('b', args)).url).not.toEqual(page.url)
      await expect(store.read('b', page.url, '')).rejects.toThrow()
      await expect(store.read('a', page.url, '../secret')).rejects.toThrow()
      expect((await new LocalArtifacts(dir).read('a', page.url, '')).data).toEqual(Buffer.from('new').toString('base64'))
      const call = { type: 'mcpToolCall', server: 'devtool', tool: 'create_artifact', arguments: args, id: 'tool', result: { content: [{ type: 'text', text: JSON.stringify(page) }] } }
      expect(chatArtifacts(codexItemRows({ ...call, status: 'completed' }))).toEqual([{ ...page, toolUseId: 'tool', publishes: 1 }])
      expect(chatArtifacts(codexItemRows({ ...call, status: 'failed' }))).toEqual([])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('accepts project previews on loopback only', async () => {
    const store = new LocalArtifacts('')
    for (const url of ['https://localhost.example.com:99', 'file:///etc/hosts', 'javascript:void(0)', 'http://user@localhost:1234', 'http://localhost:3000@evil.example:42']) {
      await expect(store.create('a', { title: 'Preview', url })).rejects.toThrow()
    }
    const input = { title: 'App', url: 'http://localhost:4921/settings' }
    expect(await store.create('a', input)).toEqual(input)
  })

  it('rejects malformed or multiline chip requests and expands the explicit command', () => {
    expect(selectionFromMessage('devtool-select:{', 'a', 'App')).toBeNull()
    expect(selectionFromMessage('devtool-select:' + JSON.stringify({ label: 'a\nb', group: '' }), 'a', 'App')).toBeNull()
    expect(artifactPrompt('/artifact Compare two layouts', [])).toContain('create_artifact')
    expect(artifactPrompt('/artifacts', [])).toEqual('/artifacts')
  })
})
