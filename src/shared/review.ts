/**
 * Who reviews a task's work before Autopilot lands it, the rules every process
 * reads. Agent reviewers run one after the other, each headless and read-only
 * (`main/agent-review.ts`); findings go back to the task's own agent, and once
 * it fixed them the review starts over at the first reviewer, so whatever lands
 * was passed by all of them. After `rounds` reviews with findings left the task
 * is handed back. `you` comes last: the task waits for the user's ✓ Done.
 */
import { AI_TAB_META, AI_TAB_TYPES, type AiTabType, type AppConfig, type Project, type TaskAutopilot } from './types'

export type Reviewer = AiTabType | 'you'

/** How a task is reviewed. No reviewers: it lands unreviewed. */
export interface ReviewSettings {
  reviewers: Reviewer[]
  /** Reviews before it is handed back with findings left (each one but the last is followed by a fix). */
  rounds: number
}

export const REVIEWERS: readonly Reviewer[] = [...AI_TAB_TYPES, 'you']
export const REVIEW_DEFAULT_ROUNDS = 3
export const REVIEW_MAX_ROUNDS = 10

/** Why a run waits for the user once the agents are through. */
export const YOUR_REVIEW_REASON = 'Ready for your review: Done lands it'

export function isReviewer(value: unknown): value is Reviewer {
  return typeof value === 'string' && (REVIEWERS as readonly string[]).includes(value)
}

export function reviewerLabel(reviewer: Reviewer): string {
  return reviewer === 'you' ? 'You' : reviewer === 'claude' ? 'Claude' : AI_TAB_META[reviewer].label
}

/** Known reviewers once each, in the order given, `you` last; 1..{@link REVIEW_MAX_ROUNDS} rounds. */
export function normalizeReview(raw: { reviewers?: unknown; rounds?: unknown } | null | undefined): ReviewSettings {
  const asked = Array.isArray(raw?.reviewers) ? raw.reviewers.filter(isReviewer) : []
  const agents = [...new Set(asked)].filter(reviewer => reviewer !== 'you')
  const rounds = Math.round(Number(raw?.rounds ?? REVIEW_DEFAULT_ROUNDS))
  return {
    reviewers: asked.includes('you') ? [...agents, 'you'] : agents,
    rounds: Number.isFinite(rounds) ? Math.max(1, Math.min(REVIEW_MAX_ROUNDS, rounds)) : REVIEW_DEFAULT_ROUNDS
  }
}

/** The agents turned on in Settings: the ones that can be asked to review. */
export function enabledAgents(config: Partial<Pick<AppConfig, 'enableClaude' | 'enableCodex' | 'enablePi' | 'enableGemini' | 'enableVibe'>> | null | undefined): AiTabType[] {
  const on: Record<AiTabType, boolean> = {
    claude: !!config?.enableClaude,
    codex: !!config?.enableCodex,
    pi: !!config?.enablePi,
    gemini: !!config?.enableGemini,
    vibe: !!config?.enableVibe
  }
  return AI_TAB_TYPES.filter(agent => on[agent])
}

/** Which agent reviews when nobody chose: Codex, Claude, Antigravity, Vibe, Pi, the first one there that didn't write the code; else the author, in a fresh session. */
const PREFERENCE: readonly AiTabType[] = ['codex', 'claude', 'gemini', 'vibe', 'pi']

export function automaticReview(author: AiTabType, available: readonly AiTabType[]): ReviewSettings {
  const order = PREFERENCE.filter(agent => available.includes(agent))
  return { reviewers: [order.find(agent => agent !== author) ?? author], rounds: REVIEW_DEFAULT_ROUNDS }
}

/** The review a task gets when it didn't ask for one: its project's (Project settings), else {@link automaticReview}. */
export function projectReview(project: Pick<Project, 'review'> | undefined, author: AiTabType, available: readonly AiTabType[]): ReviewSettings {
  return project?.review ? normalizeReview(project.review) : automaticReview(author, available)
}

/** What a run stores of its review. */
export function autopilotReview(review: ReviewSettings | null | undefined): Pick<TaskAutopilot, 'reviewers' | 'reviewRounds'> {
  return review && review.reviewers.length > 0 ? { reviewers: [...review.reviewers], reviewRounds: review.rounds } : {}
}

/** A run's review. `review: true` alone (older data, the phone) is one by Codex. */
export function reviewOf(autopilot: Partial<Pick<TaskAutopilot, 'review' | 'reviewers' | 'reviewRounds'>> | undefined): ReviewSettings {
  const reviewers = autopilot?.reviewers ?? (autopilot?.review ? ['codex'] : [])
  return normalizeReview({ reviewers, rounds: autopilot?.reviewRounds })
}

/** "Codex, then Claude, then you". */
export function reviewersText(reviewers: readonly Reviewer[]): string {
  return reviewers.map((reviewer, i) => (reviewer === 'you' ? (i === 0 ? 'You' : 'you') : reviewerLabel(reviewer))).join(', then ')
}

/** A run stopped with findings nobody fixed yet: it can be given more reviews. */
export function canReviewAgain(autopilot: TaskAutopilot | undefined): boolean {
  return autopilot?.phase === 'stopped' && !!autopilot.findings && !autopilot.loop
}
