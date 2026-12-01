import type { LoopEvidence, LoopJudge, LoopMetric, LoopRound, LoopScore, LoopShot, Task, TaskAutopilot, TaskLoop } from './types'

/**
 * Autopilot loop: a scored improvement loop, the rules both processes read.
 *
 * Round 0 the first judge writes a rubric and scores the original state.
 * Every round after it the worker improves the task, DevTool commits a
 * checkpoint, and the judges score it in order: a judge is asked only once the
 * one before it gave the target. Every judge at the target lands the task. A
 * round whose first score falls below the best round's (and under the target)
 * is reset to the best round's checkpoint. When the rounds run out, the folder
 * goes back to the best round and the task is handed back.
 *
 * Judges are tasks of their own (`Task.judgeOf`) working in the worker's
 * folder while the worker waits, so they build and run what the worker built
 * and look for themselves. Main's `LoopDriver` (main/autopilot-loop.ts) moves
 * a loop on; this file holds what it decides and says.
 */

export const LOOP_JUDGES: readonly LoopJudge[] = ['codex', 'claude']
export const LOOP_DEFAULT_ROUNDS = 5
export const LOOP_MAX_ROUNDS = 20
export const LOOP_DEFAULT_TARGET = 8

export const JUDGE_LABEL: Record<LoopJudge, string> = { codex: 'Codex', claude: 'Claude' }

/** Most screenshots and metrics one agent shows of one round. */
export const LOOP_SHOT_LIMIT = 8
export const LOOP_METRIC_LIMIT = 20

/** What the compose box asks for: the loop's settings. */
export interface LoopSettings {
  target: number
  rounds: number
  judges: LoopJudge[]
}

/** The settings made safe: a score 1-10, 1..LOOP_MAX_ROUNDS rounds, known judges once each in their order. */
export function normalizeLoopSettings(settings: Partial<LoopSettings>): LoopSettings | null {
  const target = Math.round(Number(settings.target))
  const rounds = Math.round(Number(settings.rounds ?? LOOP_DEFAULT_ROUNDS))
  const judges = LOOP_JUDGES.filter(judge => (settings.judges ?? LOOP_JUDGES).includes(judge))
  if (!Number.isFinite(target) || target < 1 || target > 10) return null
  if (!Number.isFinite(rounds) || rounds < 1 || rounds > LOOP_MAX_ROUNDS) return null
  if (judges.length === 0) return null
  return { target, rounds, judges }
}

export function newLoop(settings: LoopSettings, brief: string, mode?: string): TaskLoop {
  return { ...settings, brief, ...(mode ? { mode } : {}), round: 0, history: [] }
}

/** A score a judge may give. */
export function validScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10
}

/** The judge after `judge` in the loop's order, or null when it is the last. */
export function judgeAfter(loop: TaskLoop, judge: LoopJudge): LoopJudge | null {
  const index = loop.judges.indexOf(judge)
  return index >= 0 && index + 1 < loop.judges.length ? loop.judges[index + 1] : null
}

/** A round's first judge's score: what rounds are ranked by. */
export function roundScore(round: LoopRound | undefined): number | null {
  return round?.scores[0]?.score ?? null
}

/**
 * `SCORE: 7/10` as the last non-empty line of a judge's reply: the fallback for
 * a judge that couldn't call `submit_score`. Only that line counts, so a score
 * quoted from what the judge read (the worker's summary, a file) doesn't.
 */
export function parseScoreLine(text: string): number | null {
  const last = text.trim().split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? ''
  const match = /^[`*_]*SCORE\s*[:=]\s*(\d+(?:[.,]\d+)?)(?:\s*\/\s*10)?[`*_.]*$/i.exec(last)
  if (!match) return null
  const score = Number(match[1].replace(',', '.'))
  return validScore(score) ? score : null
}

/** What happens after a judge scored round `round` (> 0). */
export type LoopDecision =
  /** The judge after it scores the same round. */
  | { kind: 'next-judge'; judge: LoopJudge }
  /** Every judge gave the target: land. */
  | { kind: 'success' }
  /** Back to the worker with the findings (after a reset to the best round when `revert`). */
  | { kind: 'feedback'; revert: boolean }
  /** The last round fell short: back to the best round, handed to the user. */
  | { kind: 'out-of-rounds'; revert: boolean }

/**
 * The step after `judge` gave `score` for the loop's current round, with the
 * round's earlier scores already in `loop.history`. `revert` asks for the
 * folder to go back to the best round: only a first score below the best
 * round's and under the target does (a round that clears the target goes on to
 * the next judge whatever it ranks).
 */
export function decide(loop: TaskLoop, judge: LoopJudge, score: number): LoopDecision {
  if (score >= loop.target) {
    const next = judgeAfter(loop, judge)
    if (next) return { kind: 'next-judge', judge: next }
    return { kind: 'success' }
  }
  const first = judge === loop.judges[0]
  const revert = first && !!loop.best && score < loop.best.score
  return loop.round >= loop.rounds ? { kind: 'out-of-rounds', revert } : { kind: 'feedback', revert }
}

/**
 * The loop's best round after the first judge gave `score` for round `round`
 * at `commit`: a tie goes to the newer round (it has the later fixes).
 */
export function betterBest(loop: TaskLoop, round: number, score: number, commit: string): TaskLoop['best'] {
  if (loop.best && score < loop.best.score) return loop.best
  return { round, score, commit }
}

/** The loop with `score` added to round `round`'s scores (the round made when missing). */
export function withScore(loop: TaskLoop, round: number, entry: LoopScore, commit?: string): TaskLoop {
  const existing = loop.history.find(r => r.round === round)
  const updated: LoopRound = existing
    ? { ...existing, scores: [...existing.scores.filter(s => s.judge !== entry.judge), entry] }
    : { round, ...(commit ? { commit } : {}), scores: [entry] }
  const history = existing
    ? loop.history.map(r => (r.round === round ? updated : r))
    : [...loop.history, updated].sort((a, b) => a.round - b.round)
  return { ...loop, history }
}

// ---- evidence: what the user follows a loop by --------------------------------------

/** An agent's `metrics` argument made safe, or an error saying what is wrong. */
export function parseMetrics(raw: unknown): LoopMetric[] | string {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return '`metrics` must be a list of { name, value, unit, better }.'
  if (raw.length > LOOP_METRIC_LIMIT) return `At most ${LOOP_METRIC_LIMIT} metrics.`
  const metrics: LoopMetric[] = []
  for (const item of raw) {
    const m = item as Record<string, unknown>
    if (!m || typeof m !== 'object') return 'Each metric is an object { name, value, unit, better }.'
    const name = typeof m.name === 'string' ? m.name.trim().slice(0, 80) : ''
    if (!name) return 'Each metric needs a `name`.'
    if (typeof m.value !== 'number' || !Number.isFinite(m.value)) return `Metric "${name}": \`value\` must be a number.`
    const unit = typeof m.unit === 'string' && m.unit.trim() ? m.unit.trim().slice(0, 20) : undefined
    const better = m.better === 'higher' || m.better === 'lower' ? m.better : undefined
    metrics.push({ name, value: m.value, ...(unit ? { unit } : {}), ...(better ? { better } : {}) })
  }
  return metrics
}

/** An agent's `screenshots` argument made safe ({ path, caption } each), or an error saying what is wrong. */
export function parseShotArgs(raw: unknown): { path: string; caption: string }[] | string {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) return '`screenshots` must be a list of { path, caption }.'
  if (raw.length > LOOP_SHOT_LIMIT) return `At most ${LOOP_SHOT_LIMIT} screenshots.`
  const shots: { path: string; caption: string }[] = []
  for (const item of raw) {
    const s = item as Record<string, unknown>
    const file = s && typeof s.path === 'string' ? s.path.trim() : ''
    if (!file) return 'Each screenshot needs a `path`.'
    const caption = typeof s.caption === 'string' && s.caption.trim() ? s.caption.trim().slice(0, 120) : file.split(/[\\/]/).pop()!
    shots.push({ path: file, caption })
  }
  return shots
}

/** The loop with `entry` as what its agent showed of its round (replacing what it showed before). */
export function withEvidence(loop: TaskLoop, entry: LoopEvidence): TaskLoop {
  const rest = (loop.evidence ?? []).filter(e => !(e.round === entry.round && e.by === entry.by))
  return { ...loop, evidence: [...rest, entry].sort((a, b) => a.round - b.round) }
}

/** Who showed a round: the worker, else the judge. */
export function evidenceByLabel(by: LoopEvidence['by']): string {
  return by === 'worker' ? 'the agent' : JUDGE_LABEL[by]
}

/** The rounds anything was shown of, in order. */
export function evidenceRounds(loop: TaskLoop): number[] {
  return [...new Set((loop.evidence ?? []).filter(e => e.shots.length > 0 || e.metrics.length > 0).map(e => e.round))].sort((a, b) => a - b)
}

/** A round's screenshots, the worker's first; each caption once (the worker's wins). */
export function roundShots(loop: TaskLoop, round: number): (LoopShot & { by: LoopEvidence['by'] })[] {
  const entries = (loop.evidence ?? []).filter(e => e.round === round)
    .sort((a, b) => (a.by === 'worker' ? -1 : b.by === 'worker' ? 1 : 0))
  const seen = new Set<string>()
  const shots: (LoopShot & { by: LoopEvidence['by'] })[] = []
  for (const entry of entries) {
    for (const shot of entry.shots) {
      const key = shot.caption.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      shots.push({ ...shot, by: entry.by })
    }
  }
  return shots
}

/** One metric across the rounds: a judge's measurement wins over the worker's for the same round. */
export interface MetricRow {
  name: string
  unit?: string
  better?: 'higher' | 'lower'
  values: Record<number, number>
}

export function metricRows(loop: TaskLoop): MetricRow[] {
  const rows = new Map<string, MetricRow>()
  const entries = [...(loop.evidence ?? [])].sort((a, b) => a.round - b.round || (a.by === 'worker' ? -1 : b.by === 'worker' ? 1 : 0))
  for (const entry of entries) {
    for (const metric of entry.metrics) {
      const key = metric.name.toLowerCase()
      const row = rows.get(key) ?? { name: metric.name, values: {} }
      row.values[entry.round] = metric.value
      if (metric.unit && !row.unit) row.unit = metric.unit
      if (metric.better && !row.better) row.better = metric.better
      rows.set(key, row)
    }
  }
  return [...rows.values()]
}

/** Whether going from `from` to `to` is better (1), worse (-1), or unknown/same (0). */
export function metricTrend(row: Pick<MetricRow, 'better'>, from: number, to: number): -1 | 0 | 1 {
  if (!row.better || from === to) return 0
  return (to > from) === (row.better === 'higher') ? 1 : -1
}

/** The captions and metric names shown so far, so later rounds use the same. */
function shownSoFar(loop: TaskLoop): { captions: string[]; metrics: string[] } {
  const captions = new Set<string>()
  const metrics = new Set<string>()
  for (const entry of loop.evidence ?? []) {
    for (const shot of entry.shots) captions.add(shot.caption)
    for (const metric of entry.metrics) metrics.add(`${metric.name}${metric.unit ? ` (${metric.unit})` : ''}`)
  }
  return { captions: [...captions], metrics: [...metrics] }
}

function shownSoFarLines(loop: TaskLoop): string[] {
  const { captions, metrics } = shownSoFar(loop)
  const lines: string[] = []
  if (captions.length) lines.push(`Screens shown so far (reuse these captions): ${captions.map(c => `"${c}"`).join(', ')}.`)
  if (metrics.length) lines.push(`Metrics shown so far (reuse these names and units): ${metrics.join(', ')}.`)
  return lines
}

/** What the worker is asked to show each round; `baseline` when the original state isn't shown yet. */
function progressRules(loop: TaskLoop, baseline: boolean): string[] {
  return [
    'Show the user your progress: they follow this loop in DevTool and see what you report with the `devtool` MCP tool `loop_evidence`' +
      ' (`screenshots`: [{ path, caption }] of image files you took; `metrics`: [{ name, value, unit, better: "higher" | "lower" }]).',
    '- Visual work (design, layout, copy on screen): screenshots of the screens the brief is about, each caption naming the screen.',
    '- Performance or anything measurable: the numbers (timings, sizes, counts, test results).',
    '- The same captions and metric names every round, so the rounds line up. Skip what doesn\'t apply; skip it all when nothing is visual or measurable.',
    ...(baseline ? ['- Before you change anything, capture the original state that way and call `loop_evidence` with `baseline: true`.'] : []),
    '- When the round\'s work is done, capture the same again and call `loop_evidence` before your summary.',
    ...shownSoFarLines(loop)
  ]
}

/** Whether the original state was shown (screenshots or numbers). */
function hasBaseline(loop: TaskLoop): boolean {
  return (loop.evidence ?? []).some(e => e.round === 0 && (e.shots.length > 0 || e.metrics.length > 0))
}

// ---- what people read ---------------------------------------------------------------

/** "Loop · round 2/5 · best 7 · Codex judging": an Inbox row's line, or null when there's nothing to add. */
export function loopLine(autopilot: TaskAutopilot | undefined): string | null {
  const loop = autopilot?.loop
  if (!loop || !autopilot) return null
  const parts = ['Loop']
  parts.push(loop.round === 0 ? 'rubric' : `round ${loop.round}/${loop.rounds}`)
  if (loop.best) parts.push(`best ${formatScore(loop.best.score)}`)
  parts.push(`target ${loop.target}`)
  if (autopilot.phase === 'judging' && loop.judging) parts.push(`${JUDGE_LABEL[loop.judging.agent]} ${loop.round === 0 ? 'writing the rubric' : 'judging'}`)
  else if (autopilot.phase === 'landing') parts.push('landing')
  else if (autopilot.phase === 'working' || autopilot.phase === 'fixing') parts.push('working')
  return parts.join(' · ')
}

export function formatScore(score: number): string {
  return Number.isInteger(score) ? String(score) : score.toFixed(1)
}

/** The scores so far as a Markdown table, one row per round. */
export function historyTable(loop: TaskLoop): string {
  if (loop.history.length === 0) return '(no rounds scored yet)'
  const head = `| Round | ${loop.judges.map(j => JUDGE_LABEL[j]).join(' | ')} | |`
  const rule = `|---|${loop.judges.map(() => '---').join('|')}|---|`
  const rows = loop.history.map(round => {
    const cells = loop.judges.map(judge => {
      const score = round.scores.find(s => s.judge === judge)
      return score ? `${formatScore(score.score)}${score.tampered ? ' (changed files)' : ''}` : '–'
    })
    const note = round.round === 0 ? 'original state' : round.reverted ? 'reverted' : loop.best?.round === round.round ? 'best' : ''
    return `| ${round.round} | ${cells.join(' | ')} | ${note} |`
  })
  return [head, rule, ...rows].join('\n')
}

/** The loop as one Markdown page: settings, scores, rubric, and each round's findings, newest first. */
export function loopReport(task: Task): string {
  const loop = task.autopilot?.loop
  if (!loop) return ''
  const parts = [
    `**Target ${loop.target}/10** from ${loop.judges.map(j => JUDGE_LABEL[j]).join(', then ')} · ${loop.rounds} rounds` +
      (loop.best ? ` · best so far: ${loop.best.round === 0 ? 'the original state' : `round ${loop.best.round}`} (${formatScore(loop.best.score)})` : ''),
    '',
    historyTable(loop)
  ]
  if (task.autopilot?.phase === 'stopped' && task.autopilot.reason) parts.push('', `_Stopped: ${task.autopilot.reason}_`)
  parts.push('', '### Rubric', '', loop.rubric ?? '_Not written yet._')
  for (const round of [...loop.history].reverse()) {
    for (const score of [...round.scores].reverse()) {
      if (!score.findings) continue
      parts.push('', `### Round ${round.round} · ${JUDGE_LABEL[score.judge]} ${formatScore(score.score)}/10${round.reverted ? ' (reverted)' : ''}`, '', score.findings)
    }
  }
  return parts.join('\n')
}

// ---- prompts ------------------------------------------------------------------------

const quote = (text: string): string => text.split('\n').map(line => `> ${line}`).join('\n')

function judgesInWords(loop: TaskLoop): string {
  const names = loop.judges.map(j => JUDGE_LABEL[j])
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')}, then ${names.at(-1)}`
}

/** The worker's first prompt: the user's brief, then how the loop runs and the rubric. */
export function workerFirstPrompt(loop: TaskLoop): string {
  const baseline = roundScore(loop.history.find(r => r.round === 0))
  return [
    loop.brief,
    '',
    '---',
    `DevTool runs this task as an Autopilot loop. Each time your turn ends, DevTool commits your changes as a checkpoint and independent judges (${judgesInWords(loop)}) score the result from 1 to 10 against the rubric below.`,
    'The judges gather their own evidence: they build and run the app, test and measure it themselves, and look beyond what you point them at. Your summary is only a hint to them.',
    `The loop ends when every judge gives at least ${loop.target}/10, or after ${loop.rounds} ${loop.rounds === 1 ? 'round' : 'rounds'}. A round that scores worse than the best one so far is reset to that round's checkpoint.`,
    '',
    `Rubric (written by ${JUDGE_LABEL[loop.judges[0]]} from the original state${baseline !== null ? `, which it scored ${formatScore(baseline)}/10` : ''}):`,
    '',
    loop.rubric ?? '(none)',
    '',
    ...progressRules(loop, !hasBaseline(loop)),
    '',
    ...roundRules(1, loop)
  ].join('\n')
}

function roundRules(round: number, loop: TaskLoop): string[] {
  return [
    `Now do round ${round} of ${loop.rounds}. Work through the whole round in this one turn without asking questions, and check that your changes work.`,
    'End with a short summary: what you changed and how you checked it. Don\'t commit, reset or land: DevTool does that.'
  ]
}

/** What the worker is told after a round fell short. */
export function workerFeedbackPrompt(loop: TaskLoop, args: {
  round: number
  judge: LoopJudge
  score: number
  findings: string
  /** Reset to the best round: its number, score and the dropped round's commit. */
  reverted?: { toRound: number; toScore: number; droppedCommit?: string }
  tampered?: boolean
}): string {
  const { round, judge, score, findings, reverted } = args
  const lines = [
    `Round ${round} of ${loop.rounds}: ${JUDGE_LABEL[judge]} scored it ${formatScore(score)}/10 (target ${loop.target}).`,
    '',
    findings.trim() || '(no findings given)',
    ''
  ]
  if (reverted) {
    lines.push(
      `That is below the best round so far (round ${reverted.toRound}, ${formatScore(reverted.toScore)}/10), so DevTool reset the files to ${reverted.toRound === 0 ? 'the original state' : `round ${reverted.toRound}'s checkpoint`}.` +
        ` Your round ${round} changes are gone from the folder${reverted.droppedCommit ? ` (commit ${reverted.droppedCommit.slice(0, 12)} still has them)` : ''}. That direction didn't work: try a different approach.`,
      ''
    )
  }
  if (args.tampered) lines.push(`(${JUDGE_LABEL[judge]} changed files while judging; DevTool put them back. Nothing of yours was lost.)`, '')
  lines.push(
    'Scores so far:',
    '',
    historyTable(loop),
    '',
    'Rubric:',
    '',
    loop.rubric ?? '(none)',
    '',
    ...progressRules(loop, !hasBaseline(loop)),
    '',
    ...roundRules(round + 1, loop)
  )
  return lines.join('\n')
}

/** Everything a judge is told. `base`: the original state's commit; `previous`: the last round's checkpoint. */
export function judgePrompt(loop: TaskLoop, args: {
  judge: LoopJudge
  round: number
  base: string
  previous?: string
  summary?: string
}): string {
  const { round, base, previous, summary } = args
  const lines = [
    `You are a judge in a DevTool Autopilot loop. Another agent works on this task in this folder:`,
    '',
    quote(loop.brief),
    ''
  ]
  if (round === 0) {
    lines.push(
      'Nothing has been changed yet: you see the original state.',
      '1. Write a rubric for this task: 3 to 5 criteria that together make a 10/10 result, and for each one what you will check and how (which screens and flows, which benchmark or measurement, which commands).',
      '   Cover everything the task touches, not only the main screen or the obvious path. The rubric is fixed for the whole loop and every judge uses it.',
      '2. Check the current state yourself against it and score it from 1 to 10. That is the baseline later rounds are compared with; note the measurements you took.'
    )
  } else {
    lines.push(
      `This is round ${round} of ${loop.rounds}. The agent's changes since the original state: \`git diff ${base}\`` +
        (previous && previous !== base ? `; this round alone: \`git diff ${previous} HEAD\`.` : '.'),
      ...(summary ? ['', 'The agent says:', '', quote(summary.trim()), '', 'Treat that as a hint only. Check for yourself, and look beyond what it points at.'] : []),
      '',
      'Rubric:',
      '',
      loop.rubric ?? '(none)',
      '',
      'Scores so far:',
      '',
      historyTable(loop),
      '',
      `Score the current state from 1 to 10 against the rubric. ${loop.target}/10 is the bar the user set for good enough: give it only when it is met.`
    )
  }
  lines.push(
    '',
    'How to judge:',
    '- Gather your own evidence: build and run the app, open every screen and flow the rubric names (and others the changes touch), take screenshots, run the benchmarks or tests. Read the code too.',
    '- Don\'t change, add, commit or delete any file in this folder: DevTool checks, puts back anything you change and tells the agent. Build output and caches are fine. Keep screenshots and notes in a scratch folder outside it (for example under $TMPDIR).',
    '- Use free ports and a scratch config dir rather than the defaults, and stop every process you started before you finish.',
    '',
    `When you are done, call the \`devtool\` MCP tool \`submit_score\` with \`score\` (1-10) and \`findings\`: what keeps it from 10, most important first, each one concrete (where, what is wrong, what to do)` +
      (round === 0 ? ', and `rubric`: the rubric as Markdown.' : '.'),
    'Give it your evidence too, for the user who follows the loop: `screenshots` ([{ path, caption }]: absolute paths of images you took, each caption naming the screen) and `metrics` ([{ name, value, unit, better: "higher" | "lower" }]: what you measured). Use the same captions and names across rounds.',
    ...shownSoFarLines(loop),
    'If you can\'t call it, end your reply with the findings' + (round === 0 ? ' and the rubric' : '') + ' and a last line `SCORE: n/10`. Then end your turn; DevTool closes this task.'
  )
  return lines.join('\n')
}

/** What a judge is told when its turn ended without a score. */
export function judgeReminder(round: number): string {
  return `You ended your turn without a score. Call the \`devtool\` MCP tool \`submit_score\` now (\`score\`, \`findings\`${round === 0 ? ', `rubric`' : ''}), or end your reply with a line \`SCORE: n/10\`.`
}
