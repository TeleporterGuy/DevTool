#!/usr/bin/env node
// A stand-in for `vibe-acp` 3.2 (Agent Client Protocol over stdio), with the
// answers the real one gave. Session "known" has a past exchange; "moved" belongs
// to another folder; "held" is open in another process. It writes what it was
// asked to FAKE_VIBE_LOG, asks for folder trust with FAKE_VIBE_UNTRUSTED, and a
// prompt with "ask me" asks a question instead of running a command.
import fs from 'node:fs'

if (process.argv.length > 2) {
  process.stderr.write(`vibe-acp: error: unrecognized arguments: ${process.argv.slice(2).join(' ')}\n`)
  process.exit(2)
}

const MODES = ['ask', 'accept-edits', 'smart-approve', 'auto-approve']
const state = { mode: 'accept-edits', model: 'medium', thinking: 'high' }
let buffer = ''
let pendingPrompt = null
let sid = 'vibe-new'
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })
const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
const log = (line) => { if (process.env.FAKE_VIBE_LOG) fs.appendFileSync(process.env.FAKE_VIBE_LOG, `${line}\n`) }

const configOptions = () => [
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: state.mode, options: MODES.map((value) => ({ value, name: value })) },
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model, options: [
    { value: 'medium', name: 'Medium', description: 'mistral-medium', _meta: { thinking_levels: ['low', 'high'] } },
    { value: 'large', name: 'Large', description: 'mistral-large', _meta: { thinking_levels: ['low', 'high', 'max'] } }
  ] },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: state.thinking, options: ['low', 'high', 'max'].map((value) => ({ value, name: value })) }
]
const session = () => ({
  modes: { currentModeId: state.mode, availableModes: MODES.map((id) => ({ id, name: id })) },
  configOptions: configOptions(),
  _meta: { workspace_trust: process.env.FAKE_VIBE_UNTRUSTED
    ? { status: 'untrusted', details: { detectedFiles: process.env.FAKE_VIBE_UNTRUSTED.split(','), repoDetectedFiles: [], availableDecisions: ['trust_repo', 'trust_cwd', 'decline'] } }
    : { status: 'untrusted', details: null } }
})

function handle(m) {
  if (m.method) log(`${m.method} ${JSON.stringify(m.params ?? {})}`)
  switch (m.method) {
    case 'initialize':
      return result(m.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true, sse: false } }, authMethods: [{ id: 'browser-auth', name: 'Sign in' }] })
    case 'session/new':
      if (process.env.FAKE_VIBE_SIGNED_OUT) return fail(m.id, -32000, 'Sign in to Mistral to continue.')
      return result(m.id, { sessionId: sid, ...session() })
    case 'session/load':
      if (m.params.sessionId === 'moved') return fail(m.id, -32602, 'Session moved belongs to /old, not /new')
      if (m.params.sessionId === 'held') return fail(m.id, -31011, 'This session is open in another Vibe process (pid 7). Close it there, or end that process, then try again.')
      if (m.params.sessionId !== 'known') return fail(m.id, -32002, `Session not found: ${m.params.sessionId}`)
      sid = 'known'
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } })
      update({ sessionUpdate: 'user_message_chunk', content: { type: 'resource', resource: { uri: 'devtool://context', mimeType: 'text/markdown', text: 'DEVTOOL NOTE' } } })
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } })
      return result(m.id, session())
    case 'session/set_mode':
      // The real one answers an unknown mode the same way, and keeps its own.
      if (MODES.includes(m.params.modeId)) state.mode = m.params.modeId
      return result(m.id, {})
    case 'session/set_config_option':
      if (m.params.configId === 'model' && !['medium', 'large'].includes(m.params.value)) return fail(m.id, -32602, `Unknown model ${m.params.value}`)
      state[m.params.configId] = m.params.value
      return result(m.id, { configOptions: configOptions() })
    case '_identity/read':
      return result(m.id, { id: 'u', email: 'me@example.com', firstName: 'Me' })
    case '_account/read':
      return result(m.id, { status: 'ready', plan: { kind: 'chat', name: 'FREE', title: 'Free' }, budget: { usagePercentage: 12.5, resetAt: '2999-01-13T00:00:00Z', windows: [{ name: 'day', usagePercentage: 99 }, { name: 'week', usagePercentage: 40, resetsAt: '2999-01-04T09:00:00Z' }] } })
    case '_trust/decision':
      return result(m.id, { trust_status: 'trusted', details: null })
    case 'session/prompt': {
      pendingPrompt = m.id
      if (JSON.stringify(m.params.prompt).includes('ask me')) {
        return send({ jsonrpc: '2.0', id: 900, method: 'elicitation/create', params: { message: 'User input required', sessionId: sid, toolCallId: 'q-1', mode: 'form', requestedSchema: { properties: {
          q0: { title: 'Colour', description: 'Which colour?', type: 'string', oneOf: [{ const: 'Red', title: 'Red (Recommended)' }, { const: 'Blue', title: 'Blue' }] },
          q0_other: { title: 'Other', type: 'string' }
        }, required: [] } } })
      }
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Running ls', kind: 'execute', status: 'in_progress', rawInput: { command: 'ls' } })
      return send({ jsonrpc: '2.0', id: 901, method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'call-1', title: 'Running ls', kind: 'execute', rawInput: { command: 'ls' } },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Allow for remainder of this session (ls)', kind: 'allow_always' },
          { optionId: 'allow_always_permanent', name: 'Always allow (ls)', kind: 'allow_always' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }
        ]
      } })
    }
    case 'session/cancel':
      if (pendingPrompt !== null) result(pendingPrompt, { stopReason: 'cancelled' })
      pendingPrompt = null
      return
    default:
      if (m.id !== undefined && m.method) return fail(m.id, -32601, 'Method not implemented')
  }
  // The answer to what the prompt asked.
  if (m.id !== undefined && !m.method && pendingPrompt !== null) {
    log(`answer ${JSON.stringify(m.result ?? m.error)}`)
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
    result(pendingPrompt, { stopReason: 'end_turn' })
    pendingPrompt = null
  }
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    if (line.trim()) handle(JSON.parse(line))
  }
})
