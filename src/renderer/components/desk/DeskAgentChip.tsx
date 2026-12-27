import React, { useEffect, useState } from 'react'
import { Check } from 'lucide-react'
import AgentIcon from '../AgentIcon'
import { agentOfTab, isChatTabType, type PromptBoxAgent } from '../../../shared/types'
import { PROMPT_BOX_AGENT_LABEL } from '../promptBox'
import { useMenuPosition, type MenuAnchor } from '../../hooks/useMenuPosition'

const chipCls = 'flex items-center justify-center size-6 shrink-0 bg-sel border-0 rounded-md p-0'

/** Quick Task's agent logo opens a keyboard-accessible menu when there are alternatives. */
export default function DeskAgentChip({ agents, agent, onPick, onClose }: {
  agents: readonly PromptBoxAgent[]
  agent: PromptBoxAgent | null
  onPick: (agent: PromptBoxAgent) => void
  /** The menu closed by a pick or Escape: focus goes back to the text. */
  onClose: () => void
}): React.ReactElement {
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null)
  const pos = useMenuPosition<HTMLDivElement>(anchor)
  useEffect(() => {
    if (!anchor) return
    const dismiss = (): void => setAnchor(null)
    window.addEventListener('mousedown', dismiss)
    return () => window.removeEventListener('mousedown', dismiss)
  }, [anchor])

  const label = agent ? PROMPT_BOX_AGENT_LABEL[agent] : 'Terminal'
  const icon = <AgentIcon agent={agent && agentOfTab(agent)} size={16} />
  if (!agent || agents.length < 2) {
    return <span className={`${chipCls} cursor-default`} title={`Starts ${label}`} data-testid="desk-compose-agent">{icon}</span>
  }

  const close = (): void => { setAnchor(null); onClose() }
  const onMenuKey = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return }
    if (e.key === 'Tab') { setAnchor(null); return }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button')]
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus()
  }

  return (
    <>
      <button
        type="button"
        className={`${chipCls} cursor-pointer hover:bg-row-sel hover:text-text transition-colors duration-(--motion-fast)`}
        title={`Starts ${label}. Click to switch.`}
        aria-label={`Switch agent, currently ${label}`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        // The open menu's outside-click listener would close it before the click toggles it.
        onMouseDown={(e) => { if (anchor) e.stopPropagation() }}
        onClick={(e) => {
          if (anchor) { close(); return }
          const r = e.currentTarget.getBoundingClientRect()
          setAnchor({ x: r.left, y: r.bottom + 4 })
        }}
        data-testid="desk-compose-agent"
      >
        {icon}
      </button>
      {anchor && (
        <div
          ref={pos.ref}
          role="menu"
          aria-label="Agent"
          className="fixed z-(--z-menu) w-[244px] bg-surface-3 border border-border-strong rounded-[10px] p-1 shadow-pop ui-pop-in"
          style={pos.style}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={onMenuKey}
          data-testid="desk-compose-agent-menu"
        >
          {agents.map(option => (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-label={PROMPT_BOX_AGENT_LABEL[option] + (isChatTabType(option) ? ' chat' : '')}
              aria-checked={option === agent}
              autoFocus={option === agent}
              className="flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md bg-transparent border-0 outline-none text-base text-text cursor-pointer text-left hover:bg-sel focus:bg-sel"
              onClick={() => { onPick(option); close() }}
              data-agent={option}
            >
              <AgentIcon agent={agentOfTab(option)} size={16} />
              <span className="flex-1 truncate">{PROMPT_BOX_AGENT_LABEL[option]}</span>
              {isChatTabType(option) && <span className="text-2xs text-text-subtle">chat</span>}
              <Check size={13} className={`shrink-0 text-text-muted ${option === agent ? '' : 'invisible'}`} />
            </button>
          ))}
        </div>
      )}
    </>
  )
}
