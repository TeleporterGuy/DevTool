import type { AiTabType } from '../../../shared/types'

/**
 * The desk's playful animations (Settings → Inbox → Playful animations). Each
 * is one short burst through the Web Animations API that then stops: an
 * endless CSS animation keeps the compositor drawing while the app is idle
 * (see `statusPulse.ts`). Nothing here holds up an action, and nothing plays
 * while the system asks for reduced motion.
 *
 * The state is per window and lives outside React, since a row that closes
 * unmounts before anything could animate it.
 */

const SPRING = 'cubic-bezier(.3,1.6,.5,1)'
const OUT = 'cubic-bezier(.2,.8,.2,1)'

let enabled = false
let openTaskIds: ReadonlySet<string> = new Set()

/** The desk column says whether to play, and which tasks are open, after every change. */
export function setWhimsyEnabled(on: boolean): void { enabled = on }
export function setOpenTasks(ids: ReadonlySet<string>): void { openTaskIds = ids }

/** Whether to animate now: switched on, no reduced motion, and a window someone can see. */
export function canPlay(): boolean {
  return enabled
    && !document.hidden
    && typeof Element.prototype.animate === 'function'
    && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
}

/**
 * Takes a burst's own element away by the clock, whatever became of its
 * animation: a covered or minimised window freezes animations but not timers.
 */
function removeAfter(el: HTMLElement, ms: number): void {
  window.setTimeout(() => el.remove(), ms + 250)
}

// --- Closing a task: a DONE stamp on its row, which then folds away.

/** Tasks a Done is landing or closing: only their rows get the stamp. */
const stamping = new Set<string>()
/** How long after Done returns the closed task may take to leave the list. */
const STAMP_GRACE_MS = 5_000

/** Done started on a task. Returns what to call once it has run, however it went. */
export function expectStamp(taskId: string): () => void {
  stamping.add(taskId)
  return () => { window.setTimeout(() => stamping.delete(taskId), STAMP_GRACE_MS) }
}

/**
 * A row is unmounting, its node still in the list: when its task is being
 * closed, a copy takes its place, gets the stamp and folds away. A row that
 * only moved to another group leaves nothing behind.
 */
export function stampLeavingRow(taskId: string, row: HTMLElement | null): void {
  if (!row?.isConnected || !stamping.has(taskId) || !canPlay()) return
  const ghost = row.cloneNode(true) as HTMLElement
  for (const el of [ghost, ...ghost.querySelectorAll<HTMLElement>('*')]) {
    el.removeAttribute('data-testid')
    el.removeAttribute('data-task-id')
  }
  ghost.inert = true
  ghost.setAttribute('aria-hidden', 'true')
  ghost.dataset.whimsy = 'stamp'
  ghost.style.pointerEvents = 'none'
  row.before(ghost)
  // After this commit, when the column has reported the tasks still open.
  queueMicrotask(() => {
    if (openTaskIds.has(taskId) || !ghost.isConnected) {
      ghost.remove()
      return
    }
    stamping.delete(taskId)
    void playStamp(ghost)
  })
}

async function playStamp(ghost: HTMLElement): Promise<void> {
  const stamp = document.createElement('span')
  stamp.textContent = 'DONE'
  stamp.className = 'absolute z-[3] left-1/2 top-1/2 px-2.5 py-0.5 rounded-[5px] border-2 border-running bg-surface text-running font-mono text-base font-bold tracking-[0.06em]'
  const at = 'translate(-50%, -50%)'
  stamp.style.transform = `${at} rotate(-7deg)`
  ghost.append(stamp)
  removeAfter(ghost, 850)
  try {
    await stamp.animate([
      { transform: `${at} rotate(-16deg) scale(2.6)`, opacity: 0 },
      { transform: `${at} rotate(-7deg) scale(.92)`, opacity: 1, offset: 0.7 },
      { transform: `${at} rotate(-7deg)`, opacity: 1 }
    ], { duration: 240, easing: 'ease-in' }).finished
    ghost.style.overflow = 'hidden'
    await ghost.animate([
      { height: `${ghost.offsetHeight}px`, opacity: 1 },
      { height: '0px', paddingTop: '0px', paddingBottom: '0px', opacity: 0 }
    ], { duration: 190, delay: 420, easing: OUT }).finished
  } catch {
    // Cancelled: the list went away under it.
  } finally {
    ghost.remove()
  }
}

// --- Agents at work: a logo moves in its agent's own way. Each ends where it began.

const MOVES: Record<AiTabType, { frames: Keyframe[]; duration: number }> = {
  claude: { duration: 900, frames: [{ transform: 'rotate(0)' }, { transform: 'rotate(-20deg)', offset: 0.2 }, { transform: 'rotate(360deg)' }] },
  codex: { duration: 520, frames: [{ transform: 'none' }, { transform: 'scaleY(.12)', offset: 0.18 }, { transform: 'none', offset: 0.36 }, { transform: 'scaleY(.12)', offset: 0.54 }, { transform: 'none' }] },
  pi: { duration: 700, frames: [{ transform: 'translateY(0) rotate(0)' }, { transform: 'translateY(-5px) rotate(90deg)', offset: 0.25 }, { transform: 'translateY(0) rotate(180deg)', offset: 0.5 }, { transform: 'translateY(-3px) rotate(270deg)', offset: 0.75 }, { transform: 'translateY(0) rotate(360deg)' }] },
  gemini: { duration: 560, frames: [{ transform: 'none' }, { transform: 'translateY(2px) scale(1.2, .7)', offset: 0.25 }, { transform: 'translateY(-6px) scale(.9, 1.15)', offset: 0.55 }, { transform: 'none' }] },
  vibe: { duration: 620, frames: [{ transform: 'none' }, { transform: 'translateX(-3px) skewX(10deg)', offset: 0.25 }, { transform: 'translateX(3px) skewX(-10deg)', offset: 0.6 }, { transform: 'none' }] }
}

/** Moves the logo of one row whose agent is at work, a different one each `turn`. */
export function playWorkingAgent(list: HTMLElement | null, turn: number): void {
  if (!list || !canPlay()) return
  const icons = [...list.querySelectorAll('[data-kind="working"]')]
    // Background work has a steady dot: the agent itself is idle.
    .filter(row => row.querySelector('.desk-pulse'))
    .map(row => row.querySelector<HTMLElement>('[data-testid="agent-icon"]'))
    .filter(icon => !!icon && !!MOVES[icon.dataset.agent as AiTabType])
  const icon = icons[turn % icons.length]
  if (!icon) return
  const move = MOVES[icon.dataset.agent as AiTabType]
  icon.animate(move.frames, { duration: move.duration, easing: 'ease-in-out' })
}

// --- The Working tab's icon: a ball per working task rolls over its line.

/** Balls drawn in the icon; more would hide the line at its size. */
export const MAX_SURFERS = 3
const SURF_MS = 1050
const SURF_GAP_MS = 300
const SURF_STEPS = 40

/** `icon` is the Working tab's svg: its line, then `MAX_SURFERS` hidden circles. */
export function playSurfers(icon: SVGSVGElement | null, working: number): void {
  const line = icon?.querySelector('path')
  const balls = [...icon?.querySelectorAll('circle') ?? []].slice(0, working)
  if (!line || balls.length === 0 || !canPlay()) return
  const length = line.getTotalLength()
  const frames = Array.from({ length: SURF_STEPS + 1 }, (_, step): Keyframe => {
    const along = step / SURF_STEPS
    // The icon's line is drawn right to left; the balls go left to right.
    const { x, y } = line.getPointAtLength(length * (1 - along))
    return {
      transform: `translate(${x}px, ${y}px)`,
      opacity: step === 0 || step === SURF_STEPS ? 0 : 1,
      // Slow up the peak, fast down the other side.
      offset: along < 0.4 ? along * 1.4 : 0.56 + (along - 0.4) * 0.44 / 0.6
    }
  })
  balls.forEach((ball, i) => ball.animate(frames, { duration: SURF_MS, delay: SURF_GAP_MS * i }))
  line.animate(
    [{ opacity: 1 }, { opacity: 0.4, offset: 0.12 }, { opacity: 0.4, offset: 0.85 }, { opacity: 1 }],
    { duration: SURF_MS + SURF_GAP_MS * (balls.length - 1) }
  )
}

// --- An agent marks its task finished: the check draws itself and hops.

const LOADED_AT = Date.now()
/** Marks already played, by task and time: a row remounts when it changes group. */
const hopped = new Set<string>()

export function playFinished(taskId: string, at: number, mark: HTMLElement | null): void {
  const key = `${taskId}:${at}`
  if (!mark || at < LOADED_AT || hopped.has(key) || !canPlay()) return
  hopped.add(key)
  const path = mark.querySelector('path')
  if (path) {
    path.setAttribute('pathLength', '1')
    const drawn = path.animate([
      { strokeDasharray: '1', strokeDashoffset: 1 },
      { strokeDasharray: '1', strokeDashoffset: 0 }
    ], { duration: 300, easing: OUT })
    drawn.onfinish = () => path.removeAttribute('pathLength')
  }
  mark.animate([
    { transform: 'none' },
    { transform: 'translateY(-6px)', offset: 0.35 },
    { transform: 'none', offset: 0.65 },
    { transform: 'translateY(-2px)', offset: 0.82 },
    { transform: 'none' }
  ], { duration: 520 })
}

// --- An agent starts to need you: a hand goes up where its dot is, once.

export function playRaisedHand(list: HTMLElement | null, taskId: string): void {
  if (!list || !canPlay()) return
  const dot = list.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"] [data-whimsy-dot]`)
  if (!dot || dot.childElementCount > 0) return
  const hand = document.createElement('span')
  hand.textContent = '✋'
  hand.setAttribute('aria-hidden', 'true')
  hand.dataset.whimsy = 'hand'
  hand.className = 'absolute right-[-3px] top-1/2 -mt-[8px] text-[13px] leading-4 origin-[70%_90%] pointer-events-none'
  dot.append(hand)
  const duration = 1500
  removeAfter(hand, duration)
  dot.animate([{ backgroundColor: 'transparent' }, { backgroundColor: 'transparent' }], { duration })
  const wave = hand.animate([
    { transform: 'translateY(12px)', opacity: 0 },
    { transform: 'none', opacity: 1, offset: 0.2 },
    { transform: 'rotate(18deg)', offset: 0.35 },
    { transform: 'rotate(-12deg)', offset: 0.5 },
    { transform: 'rotate(18deg)', offset: 0.65 },
    { transform: 'none', offset: 0.8 },
    { transform: 'none', opacity: 1 }
  ], { duration })
  wave.onfinish = wave.oncancel = () => hand.remove()
}

/**
 * The tasks that began to need you since `before`. A task not listed before
 * (the app starting, a wider scope) isn't news.
 */
export function newlyNeedsYou(before: { known: ReadonlySet<string>; needsYou: ReadonlySet<string> } | null, needsYou: ReadonlySet<string>): string[] {
  if (!before) return []
  return [...needsYou].filter(id => before.known.has(id) && !before.needsYou.has(id))
}

// --- Starting a task: a paper plane from the send button to the tab the task goes to.

export function playPaperPlane(from: HTMLElement | null, to: HTMLElement | null): void {
  if (!from || !to || !canPlay()) return
  const a = from.getBoundingClientRect()
  const b = to.getBoundingClientRect()
  const size = 14
  const x = a.left + a.width / 2 - size / 2
  const y = a.top + a.height / 2 - size / 2
  const dx = b.left + b.width / 2 - size / 2 - x
  const dy = b.top + b.height / 2 - size / 2 - y
  const plane = document.createElement('div')
  plane.dataset.whimsy = 'plane'
  plane.setAttribute('aria-hidden', 'true')
  plane.className = 'fixed z-(--z-popover) text-accent pointer-events-none'
  plane.style.left = `${x}px`
  plane.style.top = `${y}px`
  plane.innerHTML = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor"><path d="M2 21 23 12 2 3v7l13 2-13 2z"/></svg>`
  document.body.append(plane)
  removeAfter(plane, 700)
  const flight = plane.animate([
    { transform: 'rotate(-90deg)' },
    { transform: `translate(${dx * 0.12}px, -30px) rotate(-120deg) scale(1.15)`, offset: 0.25 },
    { transform: `translate(${dx * 0.6}px, -36px) rotate(-180deg) scale(1.3)`, offset: 0.6 },
    { transform: `translate(${dx}px, ${dy}px) rotate(-240deg) scale(.7)`, opacity: 0.4 }
  ], { duration: 700, easing: 'ease-in-out' })
  flight.oncancel = () => plane.remove()
  flight.onfinish = () => {
    plane.remove()
    to.animate([{ transform: 'none' }, { transform: 'scale(1.1)' }, { transform: 'none' }], { duration: 260, easing: SPRING })
  }
}

// --- Inbox zero: a plant with a leaf for each task done today (`DeskPlant`).

/** After the last row's stamp has folded away. */
const GROW_DELAY_MS = 700

export function playPlantGrow(leaves: Iterable<Element>): void {
  if (!canPlay()) return
  let i = 0
  for (const leaf of leaves) {
    leaf.animate([{ transform: 'scale(0)' }, { transform: 'none' }], { duration: 480, delay: GROW_DELAY_MS + 110 * i++, easing: SPRING, fill: 'backwards' })
  }
}

export function playPlantSway(leaves: Iterable<Element>): void {
  if (!canPlay()) return
  let i = 0
  for (const leaf of leaves) {
    leaf.animate([{ transform: 'none' }, { transform: 'rotate(8deg)' }, { transform: 'rotate(-6deg)' }, { transform: 'none' }], { duration: 600, delay: 30 * i++, easing: 'ease-in-out' })
  }
}
