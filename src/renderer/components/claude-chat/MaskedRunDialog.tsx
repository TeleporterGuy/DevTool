import React, { useLayoutEffect, useMemo, useRef } from 'react'
import { renderMasked } from './secretBlocks'

export default function MaskedRunDialog({ command, onCancel, onRun }: {
  command: string
  onCancel: () => void
  onRun: () => void
}): React.ReactElement {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const html = useMemo(() => renderMasked(command, text => {
    const el = document.createElement('span')
    el.textContent = text
    return el.innerHTML
  }), [command])
  const names = [...new Set(Array.from(command.matchAll(/\[secret ([\w.-]+)\]/g), m => m[1]))]
  return (
    <dialog ref={ref} aria-label="Review masked command" onCancel={onCancel}
      className="m-auto w-[min(640px,92vw)] rounded-xl border border-border bg-surface text-text p-5 shadow-xl backdrop:bg-black/50 pointer-events-auto">
      <h2 className="font-semibold">Run with {names.length === 1 ? 'a masked value' : `${names.length} masked values`}?</h2>
      <p className="mt-2 text-sm text-text-muted">Check the entire command. This program can read and send the values. Its arguments may be visible to other processes.</p>
      {/(?:^|\s)--interactive(?:\s|$)/.test(command) && (
        <p className="mt-2 text-sm">Run has no interactive input. Use a terminal if you need to paste a script or answer prompts.</p>
      )}
      <pre className="chat-md my-3 p-3 rounded bg-field max-h-[45vh] overflow-auto whitespace-pre-wrap break-all text-sm"
        dangerouslySetInnerHTML={{ __html: html }} />
      <p className="text-xs text-text-muted break-all">Click a black block to reveal it. {names.join(', ')}</p>
      <div className="mt-5 flex justify-end items-center gap-3 text-sm">
        <button type="button" autoFocus onClick={onCancel} className="px-3 py-1.5 rounded hover:bg-field">Cancel</button>
        <button type="button" onClick={onRun} className="px-3 py-1.5 rounded bg-accent text-accent-ink font-medium">Run once</button>
      </div>
    </dialog>
  )
}
