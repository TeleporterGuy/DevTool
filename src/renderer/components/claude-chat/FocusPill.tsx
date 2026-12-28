import React, { useMemo, useRef } from 'react'
import { ChevronUp } from 'lucide-react'
import type { ChatItem } from '../../../shared/claude-chat'

/**
 * The folded prompt over a page in Focus: a small pill that says what the
 * agent is up to and opens the prompt with its last reply.
 */
export default function FocusPill({ items, busy, waiting, hasDraft, label, onOpen }: {
  items: ChatItem[]
  busy: boolean
  /** The agent asked something and waits (you folded its card). */
  waiting: boolean
  hasDraft: boolean
  label: string
  onOpen: () => void
}): React.ReactElement {
  // The reply there was when the prompt folded: another one is news, even in the same words.
  const reply = useMemo(() => {
    if (busy) return null
    const last = items.findLast((item) => item.kind === 'user' || (item.kind === 'text' && !!item.text.trim()))
    return last?.kind === 'text' ? last.id : null
  }, [items, busy])
  const seen = useRef(reply)
  const replied = !busy && !!reply && reply !== seen.current
  const text = waiting ? `${label} needs an answer`
    : busy ? `${label} is working…`
      : hasDraft ? 'Unsent message'
        : replied ? `${label} replied` : `Reply to ${label}`
  const dot = waiting || replied ? 'bg-accent' : busy ? 'bg-status-working status-pulse' : null
  return (
    <button
      type="button"
      className="pointer-events-auto self-center mb-4 h-8 px-3.5 inline-flex items-center gap-2 rounded-full border border-border-strong bg-surface-2 text-sm text-text shadow-pop cursor-pointer hover:bg-surface-3 transition-colors duration-(--motion-fast)"
      title="Open the prompt"
      data-testid="focus-pill"
      onClick={onOpen}
    >
      {dot && <span className={`size-1.5 rounded-full ${dot}`} aria-hidden="true" />}
      {text}
      <ChevronUp size={13} className="text-text-muted" aria-hidden="true" />
    </button>
  )
}
