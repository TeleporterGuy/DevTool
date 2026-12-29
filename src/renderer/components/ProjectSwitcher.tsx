import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Search } from 'lucide-react'
import { useApp } from '../context/AppContext'
import { useAllTabStatuses, useAllTabStatusSince } from '../context/TabStatusContext'
import { useMenuPosition, type MenuAnchor } from '../hooks/useMenuPosition'
import { fuzzyMatch } from '../palette/fuzzy'
import { delegationTree, statusFrom, waitingOnChildren } from '../../shared/delegation'
import { projectTasks } from '../../shared/streams'
import { isEphemeralProject, type PinnedItem, type Project, type TabStatusValue } from '../../shared/types'
import ProjectTileBadge from './ProjectTileBadge'
import { taskStatusChip } from './taskHeaderState'
import { menuCls } from './ui'

/** What a project's row says of its tasks, the most pressing first. */
export type SwitcherState = 'attention' | 'turn' | 'working' | null

const STATE: Record<Exclude<SwitcherState, null>, { dot: string; label: string }> = {
  attention: { dot: 'bg-needs', label: 'Needs you' },
  turn: { dot: 'bg-answered', label: 'Your turn' },
  working: { dot: 'bg-text-muted desk-pulse', label: 'Working' }
}

/** The projects you added, pinned ones first, narrowed by `query` with the best match on top. */
export function switcherProjects(projects: readonly Project[], pinned: readonly PinnedItem[], query: string): Project[] {
  const pinnedIds = new Set(pinned.flatMap(item => item.type === 'project' ? [item.projectId] : []))
  const own = projects.filter(p => !isEphemeralProject(p))
  const ordered = [...own.filter(p => pinnedIds.has(p.id)), ...own.filter(p => !pinnedIds.has(p.id))]
  const text = query.trim()
  if (!text) return ordered
  return ordered
    .flatMap(project => {
      const match = fuzzyMatch(text, project.name)
      return match ? [{ project, score: match.score }] : []
    })
    .sort((a, b) => b.score - a.score)
    .map(entry => entry.project)
}

export function switcherState(project: Project, statuses: Record<string, TabStatusValue>, since: Record<string, number>, now: number): SwitcherState {
  const tree = delegationTree([project])
  const statusOf = statusFrom(statuses)
  const tones = new Set(projectTasks(project).map(task => taskStatusChip(task, statuses, since, now, waitingOnChildren(tree, task, statusOf))?.tone))
  if (tones.has('attention')) return 'attention'
  if (tones.has('turn') || tones.has('finished')) return 'turn'
  return tones.has('working') ? 'working' : null
}

/**
 * The header's project list: type to narrow it, ↑↓ and Enter or a click opens
 * that project's page. An Inbox narrowed to one project follows along; one
 * showing all projects stays as it is. Closes on Escape or a click outside.
 */
export default function ProjectSwitcher({ anchor, currentId, onClose }: {
  anchor: MenuAnchor | null
  currentId: string
  onClose: () => void
}): React.ReactElement | null {
  return anchor ? <SwitcherMenu anchor={anchor} currentId={currentId} onClose={onClose} /> : null
}

function SwitcherMenu({ anchor, currentId, onClose }: { anchor: MenuAnchor; currentId: string; onClose: () => void }): React.ReactElement {
  const { projects, pinnedItems, effectiveTheme, desk, updateDesk, selectProjectHome } = useApp()
  const statuses = useAllTabStatuses()
  const since = useAllTabStatusSince()
  const position = useMenuPosition<HTMLDivElement>(anchor)
  const [query, setQuery] = useState('')
  const shown = useMemo(() => switcherProjects(projects, pinnedItems ?? [], query), [projects, pinnedItems, query])
  // Opens on the first project that isn't the one on screen: Enter goes somewhere.
  const [active, setActive] = useState(() => Math.max(0, shown.findIndex(p => p.id !== currentId)))
  const index = Math.min(active, shown.length - 1)
  const activeRef = useRef<HTMLButtonElement>(null)
  useEffect(() => { activeRef.current?.scrollIntoView?.({ block: 'nearest' }) }, [index])

  const pick = (project: Project): void => {
    onClose()
    if (desk.scope && desk.scope.projectId !== project.id) updateDesk({ scope: { projectId: project.id } })
    selectProjectHome(project.id)
  }

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Escape') onClose()
    else if (e.key === 'ArrowDown' && shown.length > 0) setActive((index + 1) % shown.length)
    else if (e.key === 'ArrowUp' && shown.length > 0) setActive((index - 1 + shown.length) % shown.length)
    else if (e.key === 'Enter' && shown[index]) pick(shown[index])
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const now = Date.now()
  return (
    <>
      <div
        className="fixed inset-0 z-(--z-menu) [-webkit-app-region:no-drag]"
        onMouseDown={(e) => e.stopPropagation()}
        onClick={onClose}
        onContextMenu={(e) => { e.preventDefault(); onClose() }}
      />
      <div
        ref={position.ref}
        className={`fixed z-(--z-menu) w-[280px] max-h-[70vh] overflow-y-auto ${menuCls}`}
        style={position.style}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={onKeyDown}
        data-testid="project-switcher"
      >
        <label className="flex items-center gap-2 px-2.5 h-7 mb-1 border-b border-hair text-text-subtle">
          <Search size={13} className="shrink-0" aria-hidden />
          <input
            autoFocus
            role="combobox"
            aria-label="Switch project"
            aria-expanded
            aria-controls="project-switcher-list"
            aria-activedescendant={shown[index] ? `project-switcher-${shown[index].id}` : undefined}
            className="flex-1 min-w-0 bg-transparent border-0 p-0 text-sm text-text outline-none placeholder:text-text-subtle"
            placeholder="Switch project…"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setActive(0) }}
          />
        </label>
        <div id="project-switcher-list" role="listbox" aria-label="Projects">
          {shown.map((project, i) => {
            const state = switcherState(project, statuses, since, now)
            return (
              <button
                key={project.id}
                ref={i === index ? activeRef : undefined}
                id={`project-switcher-${project.id}`}
                type="button"
                role="option"
                tabIndex={-1}
                aria-selected={i === index}
                className={`flex w-full items-center gap-2 px-2.5 py-1.5 rounded-md border-0 text-base text-text text-left cursor-pointer ${i === index ? 'bg-sel' : 'bg-transparent'}`}
                onMouseMove={() => { if (i !== index) setActive(i) }}
                onClick={() => pick(project)}
                data-project-id={project.id}
              >
                <ProjectTileBadge project={project} theme={effectiveTheme} size={16} />
                <span className="flex-1 min-w-0 truncate">{project.name}</span>
                {state && <span className={`size-[7px] shrink-0 rounded-full ${STATE[state].dot}`} role="img" aria-label={STATE[state].label} title={STATE[state].label} />}
                {project.id === currentId && <Check size={13} className="shrink-0 text-text-muted" aria-label="Open now" />}
              </button>
            )
          })}
        </div>
        {shown.length === 0 && <div className="px-2.5 py-1.5 text-sm text-text-subtle">No project matches</div>}
      </div>
    </>
  )
}
