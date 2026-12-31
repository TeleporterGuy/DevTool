import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TokenUsageIndex, tallyClaudeLine, tallyCodexLine, tallyPiLine, type FileTally } from '../src/main/token-usage-index'
import { dailyTotals, formatTokenCount, localDay, rangeStartDay, rowsInRange, sumBy, sumRows, totalTokens, type TokenUsageRow } from '../src/shared/token-usage'

const T = '2026-10-30T10:00:00.000Z'
const DAY = localDay(new Date(T))

function tally(agent: FileTally['agent']): FileTally {
  return { agent, size: 0, mtimeMs: 0, offset: 0, cwd: null, buckets: {} }
}

function claudeLine(id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: 'assistant', cwd: '/p', timestamp: T, message: { id, model: 'claude-x', role: 'assistant', usage }, ...extra })
}

describe('tallyClaudeLine', () => {
  it('counts a message once although each content block repeats its usage', () => {
    const t = tally('claude')
    tallyClaudeLine(t, claudeLine('m1', { input_tokens: 1, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }))
    tallyClaudeLine(t, claudeLine('m1', { input_tokens: 1, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }))
    tallyClaudeLine(t, claudeLine('m2', { input_tokens: 2, output_tokens: 3 }))
    expect(t.cwd).toBe('/p')
    expect(t.buckets[`${DAY}|claude-x`]).toEqual([3, 23, 100, 10])
  })

  it('skips user lines and synthetic turns', () => {
    const t = tally('claude')
    tallyClaudeLine(t, JSON.stringify({ type: 'user', timestamp: T, message: { role: 'user', content: '"usage" "assistant"' } }))
    tallyClaudeLine(t, JSON.stringify({ type: 'assistant', timestamp: T, message: { id: 's', model: '<synthetic>', usage: { input_tokens: 9 } } }))
    expect(t.buckets).toEqual({})
  })
})

describe('tallyCodexLine', () => {
  it('takes the difference of running totals, with cached input split out', () => {
    const t = tally('codex')
    const count = (input: number, cached: number, output: number): string =>
      JSON.stringify({ timestamp: T, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } } } })
    tallyCodexLine(t, JSON.stringify({ timestamp: T, type: 'session_meta', payload: { cwd: '/c' } }))
    tallyCodexLine(t, JSON.stringify({ timestamp: T, type: 'turn_context', payload: { cwd: '/c', model: 'gpt-x' } }))
    tallyCodexLine(t, count(100, 40, 10))
    tallyCodexLine(t, count(100, 40, 10)) // repeated count: nothing new
    tallyCodexLine(t, count(250, 140, 30))
    expect(t.cwd).toBe('/c')
    expect(t.buckets[`${DAY}|gpt-x`]).toEqual([110, 30, 140, 0])
  })
})

describe('tallyPiLine', () => {
  it('reads the header cwd and each assistant message', () => {
    const t = tally('pi')
    tallyPiLine(t, JSON.stringify({ type: 'session', cwd: '/pi', timestamp: T }))
    tallyPiLine(t, JSON.stringify({ type: 'message', timestamp: T, message: { role: 'assistant', model: 'm', usage: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 } } }))
    tallyPiLine(t, JSON.stringify({ type: 'message', timestamp: T, message: { role: 'user', usage: { input: 99 } } }))
    expect(t.cwd).toBe('/pi')
    expect(t.buckets[`${DAY}|m`]).toEqual([5, 6, 7, 8])
  })
})

describe('TokenUsageIndex', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokens-')) })
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

  const roots = () => ({
    claude: path.join(dir, 'claude'), codex: [path.join(dir, 'codex')], pi: path.join(dir, 'pi'), agy: path.join(dir, 'agy'), vibe: path.join(dir, 'vibe')
  })
  const session = (cwd: string, id: string, output: number): string =>
    `${JSON.stringify({ type: 'assistant', cwd, timestamp: T, message: { id, model: 'claude-x', usage: { output_tokens: output } } })}\n`

  it('counts Agy generations by workspace and model, including live WAL updates and restarts', async () => {
    const { agy } = roots()
    const cwd = path.join(dir, 'project space', '.worktrees', 'task')
    fs.mkdirSync(path.join(agy, 'conversations'), { recursive: true })
    const summaries = new DatabaseSync(path.join(agy, 'conversation_summaries.db'))
    summaries.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)')
    const insert = summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?)')
    insert.run('missing', '')
    insert.run('session', JSON.stringify([pathToFileURL(cwd).href, pathToFileURL(dir).href]))
    summaries.close()
    const file = path.join(agy, 'conversations', 'session.db')
    const db = new DatabaseSync(file)
    const cache = path.join(dir, 'cache.json')
    const index = new TokenUsageIndex(cache, roots())
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (data BLOB)')
      // Step 1, created_at.seconds = 1700000000. Usage appears in both
      // generation totals and attempt metadata, with a separate cache write.
      db.prepare('INSERT INTO steps VALUES (1, ?)').run(Buffer.from('0a060880e2cfaa06', 'hex'))
      const usage = '1064180a20032850'
      const generation = Buffer.from('1201010a1c2208' + usage + '8a010a1208' + usage + '9a01026d31', 'hex')
      const append = db.prepare('INSERT INTO gen_metadata VALUES (?)')
      append.run(generation)
      await index.refresh()
      expect(index.rowsFor([dir], [path.dirname(cwd)])).toEqual([])
      expect(index.rowsFor([path.dirname(path.dirname(cwd))])).toEqual([{
        agent: 'agy', model: 'm1', day: localDay(new Date(1700000000000)), input: 100, output: 10, cacheRead: 80, cacheWrite: 3
      }])
      append.run(generation)
      await index.refresh(true)
      expect(totalTokens(sumRows(index.rowsFor([dir])))).toBe(386)
    } finally {
      db.close()
    }
    const again = new TokenUsageIndex(cache, roots())
    await again.refresh()
    expect(totalTokens(sumRows(again.rowsFor([dir])))).toBe(386)
    fs.rmSync(file)
    await again.refresh(true)
    expect(totalTokens(sumRows(again.rowsFor([dir])))).toBe(386)
  })

  it('counts what a Vibe session\'s total grew by, on the day it did, and keeps a deleted one', async () => {
    const summary = (id: string, input: number, cached: number, output: number, at: string, model = 'mistral-5-0-nano') => {
      const folder = path.join(roots().vibe, id)
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, 'listing-summary.json'), JSON.stringify({ entry: { session: { updatedAt: Date.parse(at), tokenUsage: { inputTokens: input, cachedInputTokens: cached, outputTokens: output } }, metadata: { cwd: '/p', active_model: model } } }))
    }
    const NEXT = '2026-11-02T10:00:00.000Z'
    const index = new TokenUsageIndex(path.join(dir, 'cache.json'), roots())
    summary('one', 100, 40, 10, T)
    summary('two', 7, 0, 3, T)
    await index.refresh(true)
    expect(index.rowsFor(['/p'])).toEqual([{ agent: 'vibe', model: 'mistral-5-0-nano', day: DAY, input: 67, output: 13, cacheRead: 40, cacheWrite: 0 }])

    summary('one', 250, 140, 30, NEXT, 'large')
    fs.rmSync(path.join(roots().vibe, 'two'), { recursive: true })
    // A restart goes on from the saved totals.
    const again = new TokenUsageIndex(path.join(dir, 'cache.json'), roots())
    await again.refresh(true)
    expect(again.rowsFor(['/p'])).toEqual([
      { agent: 'vibe', model: 'mistral-5-0-nano', day: DAY, input: 67, output: 13, cacheRead: 40, cacheWrite: 0 },
      { agent: 'vibe', model: 'large', day: localDay(new Date(NEXT)), input: 50, output: 20, cacheRead: 100, cacheWrite: 0 }
    ])
  })

  it('retires Gemini CLI cache entries while preserving other deleted sessions', async () => {
    const cache = path.join(dir, 'cache.json')
    const saved = { cwd: dir, buckets: { [`${DAY}|m`]: [10, 5, 0, 0] } }
    fs.writeFileSync(cache, JSON.stringify({
      version: 1,
      files: { old: { ...saved, agent: 'gemini' }, kept: { ...saved, agent: 'codex' } }
    }))
    const index = new TokenUsageIndex(cache, roots())
    await index.refresh()
    expect(index.rowsFor([dir]).map(row => row.agent)).toEqual(['codex'])
  })

  it('reads only what was appended, survives a restart and splits nested projects', async () => {
    const file = path.join(dir, 'claude', '-a', 's1.jsonl')
    const nested = path.join(dir, 'claude', '-a-b', 'sub', 'subagents', 's2.jsonl')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.mkdirSync(path.dirname(nested), { recursive: true })
    fs.writeFileSync(file, session('/a/.worktrees/t1', 'm1', 10) + '{"partial')
    fs.writeFileSync(nested, session('/a/b', 'm9', 1000))
    const cache = path.join(dir, 'cache.json')

    const index = new TokenUsageIndex(cache, roots())
    await index.refresh(true)
    expect(sumRows(index.rowsFor(['/a'], ['/a/b'])).output).toBe(10)
    expect(sumRows(index.rowsFor(['/a/b'], ['/a'])).output).toBe(1000)

    // The half-written line completes; one more message follows.
    fs.appendFileSync(file, `"}\n${session('/a', 'm2', 5)}`)
    const again = new TokenUsageIndex(cache, roots())
    await again.refresh(true)
    expect(sumRows(again.rowsFor(['/a'], ['/a/b'])).output).toBe(15)

    // A deleted session keeps counting.
    fs.rmSync(file)
    await again.refresh(true)
    expect(sumRows(again.rowsFor(['/a'], ['/a/b'])).output).toBe(15)
  })
})

describe('shared helpers', () => {
  const now = new Date(2026, 9, 30, 12)
  const row = (day: string, agent: TokenUsageRow['agent'], output: number): TokenUsageRow => ({ day, agent, model: 'm', input: 0, output, cacheRead: 0, cacheWrite: 0 })
  const rows = [row('2026-10-30', 'claude', 1), row('2026-10-25', 'codex', 10), row('2026-09-01', 'claude', 100)]

  it('filters by range and sums', () => {
    expect(rangeStartDay('today', now)).toBe('2026-10-30')
    expect(rangeStartDay('7d', now)).toBe('2026-10-24')
    expect(totalTokens(sumRows(rowsInRange(rows, 'today', now)))).toBe(1)
    expect(totalTokens(sumRows(rowsInRange(rows, '7d', now)))).toBe(11)
    expect(totalTokens(sumRows(rowsInRange(rows, 'all', now)))).toBe(111)
    expect(sumBy(rows, r => r.agent).map(s => s.key)).toEqual(['claude', 'codex'])
  })

  it('lists every day of the chart, zero when idle', () => {
    const days = dailyTotals(rows, 7, now)
    expect(days).toHaveLength(7)
    expect(days[6]).toEqual({ day: '2026-10-30', total: 1 })
    expect(days[1]).toEqual({ day: '2026-10-25', total: 10 })
  })

  it('formats counts short', () => {
    expect(formatTokenCount(812)).toBe('812')
    expect(formatTokenCount(48_200)).toBe('48.2k')
    expect(formatTokenCount(3_400_000)).toBe('3.4M')
    expect(formatTokenCount(1_234_000_000)).toBe('1.2B')
    expect(formatTokenCount(386_000_000)).toBe('386M')
  })
})
