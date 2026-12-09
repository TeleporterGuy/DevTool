#!/usr/bin/env node
// A stand-in for `gemini --acp` (Agent Client Protocol over stdio). Session
// "known" has one past exchange that `session/load` replays. A prompt runs one
// `execute` tool call that asks permission, then replies. Sign-in is needed
// before `session/new` (as with a Google login that hasn't been picked yet).
// Every request it gets is echoed to stderr as `REQ <method> <params>`.
let buffer = ''
let authenticated = false
let pendingPrompt = null
let permissionId = 900
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const result = (id, value) => send({ jsonrpc: '2.0', id, result: value })
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })

const sessionInfo = {
  modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'autoEdit', name: 'Auto Edit' }, { id: 'yolo', name: 'YOLO' }] },
  models: { currentModelId: 'gemini-pro', availableModels: [{ modelId: 'gemini-pro', name: 'Gemini Pro' }, { modelId: 'gemini-flash', name: 'Gemini Flash', description: 'fast' }] }
}

function handle(m) {
  if (m.method) process.stderr.write(`REQ ${m.method} ${JSON.stringify(m.params ?? {})}\n`)
  switch (m.method) {
    case 'initialize':
      return result(m.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, mcpCapabilities: { http: true, sse: true } },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }, { id: 'gemini-api-key', name: 'Use Gemini API key' }]
      })
    case 'authenticate':
      authenticated = m.params.methodId === 'oauth-personal'
      return result(m.id, {})
    case 'session/new':
      if (!authenticated) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
      return result(m.id, { sessionId: 'gem-new', ...sessionInfo })
    case 'session/load':
      if (m.params.sessionId !== 'known') return send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'No such session' } })
      update('known', { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } })
      update('known', { sessionUpdate: 'tool_call', toolCallId: 'h-call', title: 'ReadFile', kind: 'read', status: 'completed', locations: [{ path: '/p/notes.md' }], content: [{ type: 'content', content: { type: 'text', text: 'notes' } }] })
      update('known', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier ' } })
      update('known', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } })
      return result(m.id, sessionInfo)
    case 'session/set_mode':
    case 'session/set_model':
      return result(m.id, {})
    case 'session/prompt': {
      const sid = m.params.sessionId
      pendingPrompt = m.id
      update(sid, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Let me look' } })
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'ls', kind: 'execute', status: 'pending', rawInput: { command: 'ls' } })
      return send({
        jsonrpc: '2.0',
        id: permissionId++,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'call-1', title: 'ls', kind: 'execute' },
          options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }]
        }
      })
    }
    case 'session/cancel':
      if (pendingPrompt !== null) result(pendingPrompt, { stopReason: 'cancelled' })
      pendingPrompt = null
      return
    default:
      if (m.id !== undefined && m.method) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unknown' } })
  }
  // A reply to our permission request.
  if (m.id !== undefined && !m.method && m.result && pendingPrompt !== null) {
    const outcome = m.result.outcome
    const sid = 'gem-new'
    if (outcome.outcome === 'selected' && outcome.optionId !== 'no') {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress' })
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] })
    } else {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'failed' })
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Found ' } })
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a.txt' } })
    update(sid, { sessionUpdate: 'usage_update', used: 3000, size: 1000000 })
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
