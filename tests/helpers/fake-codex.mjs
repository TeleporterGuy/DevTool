#!/usr/bin/env node
// A stand-in for `codex app-server`: just enough JSON-RPC for one chat turn.
// The turn runs one command (asking approval first), streams a reply, and ends.
// A thread id of "known" resumes with one past turn; anything else is unknown.
let buffer = ''
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const notify = (method, params) => send({ method, params })
const THREAD = 'thread-new'
let approvalId = 100
let pendingTurn = null
// The service tier asked for (`thread/settings/update`, `turn/start`): the reply names it.
let serviceTier = null
let reviewer = 'user'
let goal = null
let turns = 0

/** A turn with no command: the skills it was handed, or a compaction. */
function quickTurn(threadId, items) {
  const turnId = `turn-q${++turns}`
  notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress' } })
  for (const item of items) notify('item/completed', { threadId, turnId, item })
  notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'completed', error: null } })
}

/** What `thread/backgroundTerminals/list` reports. */
let terminals = []
const CHILD = 'child-1'

// "spawn": one sub-agent that runs a command and reports, and a command left running in the background.
function runSpawnTurn(threadId, turnId, input) {
  notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress' } })
  notify('item/started', { threadId, turnId, item: { type: 'userMessage', id: 'u-1', clientId: input.clientUserMessageId, content: input.input } })
  notify('item/started', { threadId, turnId, item: { type: 'subAgentActivity', id: 'call-spawn', kind: 'started', agentThreadId: CHILD, agentPath: '/root/scout' } })
  notify('item/completed', { threadId, turnId, item: { type: 'subAgentActivity', id: 'call-spawn', kind: 'started', agentThreadId: CHILD, agentPath: '/root/scout' } })
  notify('turn/started', { threadId: CHILD, turn: { id: 'ct-1', items: [], status: 'inProgress' } })
  notify('item/started', { threadId: CHILD, turnId: 'ct-1', item: { type: 'commandExecution', id: 'c-exec', command: '/bin/zsh -lc ls', status: 'inProgress' } })
  notify('item/completed', { threadId: CHILD, turnId: 'ct-1', item: { type: 'commandExecution', id: 'c-exec', command: '/bin/zsh -lc ls', status: 'completed', aggregatedOutput: 'a b c' } })
  notify('item/completed', { threadId: CHILD, turnId: 'ct-1', item: { type: 'agentMessage', id: 'c-msg', text: 'Found 3 files' } })
  notify('thread/tokenUsage/updated', { threadId: CHILD, tokenUsage: { total: { totalTokens: 4200 }, last: {}, modelContextWindow: 1000 } })
  notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'exec-bg', command: "/bin/zsh -lc 'sleep 45'", status: 'inProgress', processId: '77' } })
  terminals = [{ itemId: 'exec-bg', processId: '77', command: 'sleep 45', cwd: '/tmp', osPid: null, cpuPercent: null, rssKb: null }]
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-s', text: 'Started.' } })
  notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'completed', error: null } })
}

function runTurn(threadId, turnId, input) {
  const skills = input.input.filter((i) => i.type === 'skill')
  if (skills.length > 0) {
    notify('item/started', { threadId, turnId, item: { type: 'userMessage', id: 'u-s', clientId: input.clientUserMessageId, content: input.input } })
    return quickTurn(threadId, [{ type: 'agentMessage', id: 'msg-s', text: `skills: ${skills.map((s) => `${s.name}@${s.path}`).join(', ')}` }])
  }
  notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress' } })
  notify('item/started', { threadId, turnId, item: { type: 'userMessage', id: 'u-1', clientId: input.clientUserMessageId, content: input.input } })
  // A model the account can't use: the API's error body comes through as the message.
  if (input.model === 'luna') {
    const message = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'luna' model is not supported when using Codex with a ChatGPT account.", code: 'model_not_found' } })
    notify('error', { threadId, turnId, willRetry: false, error: { message, codexErrorInfo: 'badRequest' } })
    notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'failed', error: { message, codexErrorInfo: 'badRequest' } } })
    return
  }
  const command = { type: 'commandExecution', id: 'exec-1', command: '/bin/zsh -lc ls', status: 'inProgress', aggregatedOutput: null, exitCode: null }
  notify('item/started', { threadId, turnId, item: command })
  pendingTurn = { threadId, turnId, command }
  send({ id: approvalId, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'exec-1', command: '/bin/zsh -lc ls', reason: 'listing' } })
}

function finishTurn(decision) {
  const { threadId, turnId, command } = pendingTurn
  pendingTurn = null
  const accepted = decision === 'accept' || decision === 'acceptForSession'
  notify('item/commandExecution/outputDelta', { threadId, turnId, itemId: 'exec-1', delta: 'a.txt\n' })
  notify('item/completed', { threadId, turnId, item: { ...command, status: accepted ? 'completed' : 'declined', aggregatedOutput: accepted ? 'a.txt\n' : '', exitCode: accepted ? 0 : null } })
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-1', delta: 'Done' })
  const tail = serviceTier ? ` (${serviceTier}).` : '.'
  notify('item/agentMessage/delta', { threadId, turnId, itemId: 'msg-1', delta: tail })
  notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'msg-1', text: `Done${tail}` } })
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { inputTokens: 1000, outputTokens: 20 }, total: {}, modelContextWindow: 200000 } })
  notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: null } } })
  notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'completed', error: null } })
}

function handle(message) {
  const { id, method, params } = message
  if (method === undefined && id === approvalId && pendingTurn) return finishTurn(message.result?.decision)
  switch (method) {
    case 'initialize': return send({ id, result: { userAgent: 'fake' } })
    case 'initialized': return
    case 'thread/resume':
      if (params.threadId !== 'known') return send({ id, error: { code: -32600, message: 'thread not found' } })
      return send({ id, result: { thread: { id: 'known', turns: [{ id: 't0', status: 'completed', items: [
        { type: 'userMessage', id: 'h-u', content: [{ type: 'text', text: 'earlier question' }] },
        { type: 'agentMessage', id: 'h-a', text: 'earlier answer' }
      ] }] }, model: 'gpt-x', reasoningEffort: 'medium', cwd: params.cwd } })
    case 'thread/start':
      if (process.env.FAKE_CODEX_NO_REVIEWER && params.approvalsReviewer === 'auto_review') return send({ id, error: { code: -32600, message: 'no reviewer' } })
      process.stderr.write(`start sandbox=${params.sandbox} approval=${params.approvalPolicy}\n`)
      if (params.serviceTier !== undefined) serviceTier = params.serviceTier
      if (params.approvalsReviewer) reviewer = params.approvalsReviewer
      return send({ id, result: { thread: { id: THREAD, turns: [] }, model: 'gpt-x', reasoningEffort: 'medium', serviceTier, cwd: params.cwd, approvalsReviewer: reviewer } })
    case 'thread/settings/update':
      if (process.env.FAKE_CODEX_NO_REVIEWER && params.approvalsReviewer === 'auto_review') return send({ id, error: { code: -32600, message: 'no reviewer' } })
      if (params.serviceTier !== undefined) serviceTier = params.serviceTier
      if (params.approvalsReviewer) reviewer = params.approvalsReviewer
      // The settings first, so a client reading them right after the reply sees them.
      notify('thread/settings/updated', { threadId: params.threadId, threadSettings: {
        approvalsReviewer: reviewer,
        ...(params.approvalPolicy ? { approvalPolicy: params.approvalPolicy } : {}),
        sandboxPolicy: params.sandboxPolicy ?? { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
        activePermissionProfile: params.permissions ? { id: params.permissions, extends: null } : null
      } })
      return send({ id, result: {} })
    case 'thread/goal/get':
      return send({ id, result: { goal } })
    case 'thread/goal/set':
      goal = { threadId: params.threadId, objective: params.objective ?? goal?.objective, status: params.status ?? 'active', tokenBudget: null, tokensUsed: 1500, timeUsedSeconds: 90, createdAt: 1, updatedAt: 2 }
      send({ id, result: { goal } })
      return notify('thread/goal/updated', { threadId: params.threadId, turnId: null, goal })
    case 'thread/goal/clear':
      goal = null
      send({ id, result: { cleared: true } })
      return notify('thread/goal/cleared', { threadId: params.threadId })
    case 'thread/compact/start':
      send({ id, result: {} })
      return quickTurn(params.threadId, [{ type: 'contextCompaction', id: 'compact-1' }])
    case 'review/start':
      send({ id, result: { turn: { id: 'turn-r' }, reviewThreadId: params.threadId } })
      return quickTurn(params.threadId, [
        { type: 'exitedReviewMode', id: 'review-1', review: `reviewed ${params.target.type}${params.target.instructions ? `: ${params.target.instructions}` : ''}` },
        // Codex repeats the findings as a message.
        { type: 'agentMessage', id: 'review-msg', text: `reviewed ${params.target.type}${params.target.instructions ? `: ${params.target.instructions}` : ''}` }
      ])
    case 'thread/fork':
      return send({ id, result: { thread: { id: `fork-of-${params.threadId}-${params.lastTurnId ?? 'all'}`, turns: [] } } })
    case 'thread/unsubscribe':
      return send({ id, result: { status: 'unsubscribed' } })
    case 'skills/list':
      return send({ id, result: { data: [{ cwd: params.cwds[0], errors: [], skills: [
        { name: 'grill-me', description: 'Interview', path: '/s/grill/SKILL.md', scope: 'user', enabled: true, pluginId: null },
        { name: 'docs:docs', description: 'Docs long', interface: { displayName: 'Docs', shortDescription: 'Make docs' }, path: '/s/docs/SKILL.md', scope: 'user', enabled: true, pluginId: 'docs' }
      ] }] } })
    case 'skills/config/write':
      return send({ id, result: { effectiveEnabled: params.enabled } })
    case 'externalAgentConfig/detect':
      return send({ id, result: { connectors: [], items: [
        { itemType: 'SKILLS', description: 'Migrate skills', cwd: null, details: { plugins: [], skills: [{ name: 'a' }, { name: 'b' }], sessions: [], mcpServers: [], hooks: [], subagents: [], commands: [] } },
        { itemType: 'CONFIG', description: 'Migrate settings', cwd: null, details: null }
      ] } })
    case 'externalAgentConfig/import':
      send({ id, result: { importId: 'imp-1' } })
      return notify('externalAgentConfig/import/completed', { importId: 'imp-1', itemTypeResults: params.migrationItems.map((item) => ({
        itemType: item.itemType,
        successes: item.itemType === 'SKILLS' ? [{}, {}] : [],
        failures: item.itemType === 'CONFIG' ? [{ message: 'bad toml' }] : []
      })) })
    case 'model/list':
      return send({ id, result: { data: [{ id: 'gpt-x', displayName: 'GPT X', description: 'fast', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }], serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }] }] } })
    case 'turn/start':
      if (params.serviceTier !== undefined) serviceTier = params.serviceTier
      send({ id, result: { turn: { id: 'turn-1', status: 'inProgress' } } })
      if (params.input?.[0]?.text === 'spawn') return runSpawnTurn(params.threadId, 'turn-1', params)
      return runTurn(params.threadId, 'turn-1', params)
    case 'turn/interrupt':
      send({ id, result: {} })
      if (params.threadId === CHILD) notify('turn/completed', { threadId: CHILD, turn: { id: params.turnId, items: [], status: 'interrupted', error: null } })
      return
    case 'thread/backgroundTerminals/clean':
      process.stderr.write(`clean ${params.threadId}\n`)
      return send({ id, result: {} })
    case 'thread/read':
      if (params.includeTurns && params.threadId === 'archived') {
        return send({ id, result: { thread: { id: params.threadId, turns: [{ id: 't1', status: 'completed', items: [
          { type: 'userMessage', id: 'u', content: [{ type: 'text', text: 'saved question' }] },
          { type: 'agentMessage', id: 'a', text: 'saved answer' }
        ] }] } } })
      }
      return send({ id, result: { thread: { id: params.threadId, agentNickname: 'Scout', agentRole: 'explorer', preview: 'Look around' } } })
    case 'thread/backgroundTerminals/list':
      return send({ id, result: { data: terminals, nextCursor: null } })
    case 'thread/backgroundTerminals/terminate': {
      const had = terminals.some((t) => t.processId === params.processId)
      terminals = terminals.filter((t) => t.processId !== params.processId)
      return send({ id, result: { terminated: had } })
    }
    case 'config/read':
      return send({ id, result: {
        config: { approvals_reviewer: 'guardian_subagent', approval_policy: 'on-request', sandbox_workspace_write: { network_access: true, writable_roots: ['/extra'] } },
        origins: { approval_policy: { name: { type: 'mdm', domain: 'x', key: 'y' }, version: '1' } },
        layers: [{ name: { type: 'user', file: '/home/u/.codex/config.toml', profile: null }, version: '1', config: {}, disabledReason: null }]
      } })
    case 'permissionProfile/list':
      return send({ id, result: { data: [{ id: ':workspace', description: null, allowed: true }, { id: 'locked-down', description: 'No writes', allowed: true }], nextCursor: null } })
    case 'config/batchWrite':
      process.stderr.write(`batchWrite ${JSON.stringify(params.edits)}\n`)
      return send({ id, result: { status: 'ok', version: '2', filePath: '/home/u/.codex/config.toml', overriddenMetadata: null } })
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } })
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
process.stdin.on('end', () => process.exit(0))
