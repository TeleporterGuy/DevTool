import React, { useEffect, useState } from 'react'
import { HelperText, LinkBtn, Modal, PrimaryButton } from '../ui'
import { importTypeLabel, type CodexImportItem } from '../../../shared/codex-commands'

interface Props {
  tabId: string
  onClose: () => void
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

/**
 * `/import` in a Codex chat: what Codex found of Claude Code's setup
 * (`externalAgentConfig/detect`), imported on confirm. Sessions are left
 * unticked: they are many and rarely wanted.
 */
export default function CodexImportDialog({ tabId, onClose }: Props): React.ReactElement {
  const [items, setItems] = useState<CodexImportItem[] | null>(null)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [running, setRunning] = useState(false)
  const [summary, setSummary] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    window.api.chatCodex(tabId, { op: 'import-detect' }).then((result) => {
      if (!live || result.op !== 'import-detect') return
      setItems(result.items)
      setPicked(new Set(result.items.filter((item) => item.itemType !== 'SESSIONS').map((item) => item.index)))
    }).catch((err: unknown) => { if (live) setError(errorText(err)) })
    return () => { live = false }
  }, [tabId])

  const run = async (): Promise<void> => {
    setRunning(true)
    setError(null)
    try {
      const result = await window.api.chatCodex(tabId, { op: 'import', indexes: [...picked] })
      if (result.op === 'import') setSummary(result.summary)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setRunning(false)
    }
  }

  const flip = (index: number): void => {
    setPicked((before) => {
      const next = new Set(before)
      if (next.has(index)) next.delete(index)
      else next.add(index)
      return next
    })
  }

  const footer = summary ? (
    <PrimaryButton onClick={onClose}>Done</PrimaryButton>
  ) : (
    <>
      <LinkBtn onClick={onClose}>Cancel</LinkBtn>
      <PrimaryButton disabled={running || !items || picked.size === 0} onClick={() => { void run() }}>
        {running ? 'Importing…' : `Import ${picked.size || ''}`.trim()}
      </PrimaryButton>
    </>
  )

  return (
    <Modal title="Import from Claude Code" width="w-[600px]" onClose={onClose} footer={footer}>
      {error && <HelperText><span className="text-danger whitespace-pre-wrap">{error}</span></HelperText>}
      {summary ? (
        <HelperText><span data-testid="codex-import-summary">{summary}</span> It applies to new Codex sessions; restart this chat to pick it up here.</HelperText>
      ) : !items ? (
        !error && <HelperText>Looking for Claude Code settings…</HelperText>
      ) : items.length === 0 ? (
        <HelperText>Nothing to import: Codex found no Claude Code setup it doesn’t already have.</HelperText>
      ) : (
        <>
          <HelperText>Codex copies these into its own config. Your Claude Code setup stays as it is.</HelperText>
          <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2 max-h-[55vh] overflow-y-auto" data-testid="codex-import-items">
            {items.map((item) => (
              <li key={item.index} className="border-b border-hair last:border-b-0">
                <label className="flex items-start gap-2 px-2.5 py-1.5 cursor-pointer">
                  <input type="checkbox" className="mt-0.5" checked={picked.has(item.index)} disabled={running} onChange={() => flip(item.index)} />
                  <span className="flex-1 min-w-0 flex flex-col">
                    <span className="text-sm text-text">{importTypeLabel(item.itemType)}{item.detail ? <span className="text-text-subtle"> · {item.detail}</span> : null}</span>
                    <span className="text-xs text-text-muted break-words">{item.description}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
    </Modal>
  )
}
