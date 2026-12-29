import React, { useState } from 'react'
import { ChevronRight, Folder } from 'lucide-react'
import type { TaskFolder } from '../../../shared/types'
import type { MenuAnchor } from '../../hooks/useMenuPosition'
import ContextMenu from '../ui/ContextMenu'

/** A folder's header in the Inbox: its name, how many tasks and the most urgent state among them. A click opens or closes it. */
export default function DeskFolderHead({ folder, count, state, first, last, editing, onToggle, onRename, onEdit, onShift, onRemove }: {
  folder: TaskFolder
  count: number
  state: 'needsYou' | 'unread' | 'working' | null
  first: boolean
  last: boolean
  /** Its name is being typed. */
  editing: boolean
  onToggle: () => void
  /** The typed name, or null when it was given up (Esc). */
  onRename: (name: string | null) => void
  onEdit: () => void
  onShift: (step: 1 | -1) => void
  onRemove: () => void
}): React.ReactElement {
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const open = !folder.collapsed
  const headCls = 'flex items-center gap-1.5 mx-2 pl-2 pr-3 py-1.5 rounded-lg text-base font-medium text-text'
  if (editing) {
    return (
      <div className={headCls}>
        <span className="w-3 shrink-0" />
        <Folder size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
        <FolderNameField name={folder.name} onDone={onRename} />
      </div>
    )
  }
  return (
    <>
      <button
        type="button"
        className={`${headCls} w-[calc(100%-16px)] border-0 bg-transparent text-left cursor-pointer hover:bg-row-hover outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--color-border-focus)] transition-colors duration-(--motion-fast)`}
        aria-expanded={open}
        onClick={onToggle}
        onDoubleClick={onEdit}
        onContextMenu={(e) => {
          e.preventDefault()
          // The menu key opens it at the header, not at 0,0.
          const r = e.currentTarget.getBoundingClientRect()
          setMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 24, y: r.bottom })
        }}
        data-testid="desk-folder"
        data-folder-id={folder.id}
      >
        <ChevronRight size={12} className={`shrink-0 text-text-subtle transition-transform duration-(--motion-fast) motion-reduce:transition-none ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
        <Folder size={14} className="shrink-0 text-text-muted" aria-hidden="true" />
        <span className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap">{folder.name}</span>
        <span className="ml-auto shrink-0 flex items-center gap-1.5 text-xs font-normal text-text-subtle tabular-nums">
          {state && (
            <span
              className={`w-[7px] h-[7px] rounded-full ${state === 'needsYou' ? 'bg-needs' : state === 'unread' ? 'bg-answered' : 'bg-running desk-pulse'}`}
              role="img"
              aria-label={state === 'needsYou' ? 'a task needs you' : state === 'unread' ? 'unread' : 'working'}
              data-testid="desk-folder-state"
              data-state={state}
            />
          )}
          {count}
        </span>
      </button>
      {menu && (
        <ContextMenu
          menu={menu}
          items={[
            { label: 'Rename', onSelect: onEdit },
            { label: 'Move up', disabled: first, onSelect: () => onShift(-1) },
            { label: 'Move down', disabled: last, onSelect: () => onShift(1) },
            { label: 'Remove folder, keep tasks', dividerBefore: true, onSelect: onRemove }
          ]}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  )
}

function FolderNameField({ name, onDone }: { name: string; onDone: (name: string | null) => void }): React.ReactElement {
  const [value, setValue] = useState(name)
  return (
    <input
      autoFocus
      aria-label="Folder name"
      className="bg-field border border-border-focus text-text text-base px-1 py-px rounded-sm outline-none w-full min-w-0"
      value={value}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => onDone(value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onDone(value)
        if (e.key === 'Escape') onDone(null)
      }}
      data-testid="desk-folder-name"
    />
  )
}
