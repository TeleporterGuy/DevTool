import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { Field, HelperText, LinkBtn, Modal, Switch } from '../ui'
import { skillMention, type CodexSkill } from '../../../shared/codex-commands'

interface Props {
  tabId: string
  /** Puts `$skill ` into the composer. */
  onPick: (mention: string) => void
  onClose: () => void
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, '')
}

/** Skills whose name, display name or description holds every word of `query`. */
export function filterSkills(skills: readonly CodexSkill[], query: string): CodexSkill[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return [...skills]
  return skills.filter((skill) => {
    const hay = `${skill.name} ${skill.displayName ?? ''} ${skill.description}`.toLowerCase()
    return words.every((word) => hay.includes(word))
  })
}

/**
 * `/skills` in a Codex chat: the skills Codex sees here. Picking one mentions
 * it in the message (`$name`, as Codex's own composer does); the switch turns a
 * skill on or off in Codex's config.
 */
export default function CodexSkillsDialog({ tabId, onPick, onClose }: Props): React.ReactElement {
  const [skills, setSkills] = useState<CodexSkill[] | null>(null)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      const result = await window.api.chatCodex(tabId, { op: 'skills' })
      if (result.op === 'skills') setSkills(result.skills)
    } catch (err) {
      setError(errorText(err))
    }
  }, [tabId])

  useEffect(() => { void load() }, [load])

  const toggle = async (skill: CodexSkill, enabled: boolean): Promise<void> => {
    setBusy(skill.path)
    setError(null)
    try {
      await window.api.chatCodex(tabId, { op: 'skill-enable', path: skill.path, enabled })
      await load()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(null)
    }
  }

  const matches = useMemo(() => (skills ? filterSkills(skills, query) : []), [skills, query])
  const pick = (skill: CodexSkill): void => {
    onPick(`${skillMention(skill.name)} `)
    onClose()
  }

  return (
    <Modal title="Skills" width="w-[560px]" onClose={onClose} footer={<LinkBtn onClick={onClose}>Done</LinkBtn>}>
      <Field
        autoFocus
        className="text-sm"
        placeholder={skills ? `Search ${skills.length} skills` : 'Search skills'}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && matches[0]?.enabled) { e.preventDefault(); pick(matches[0]) }
          if (e.key === 'Escape') onClose()
        }}
      />
      {error && <HelperText><span className="text-danger whitespace-pre-wrap">{error}</span></HelperText>}
      {!skills ? (
        !error && <HelperText>Loading skills…</HelperText>
      ) : matches.length === 0 ? (
        <HelperText>{skills.length === 0 ? 'Codex has no skills here. /import brings over Claude Code’s.' : 'No skill matches.'}</HelperText>
      ) : (
        <ul className="m-0 p-0 list-none flex flex-col rounded-md border-[0.5px] border-border bg-surface-2 max-h-[55vh] overflow-y-auto" data-testid="codex-skills">
          {matches.map((skill) => (
            <li key={skill.path} className="flex items-center gap-2 px-2.5 py-1.5 border-b border-hair last:border-b-0">
              <button
                type="button"
                disabled={!skill.enabled}
                onClick={() => pick(skill)}
                title={skill.enabled ? `Mention ${skillMention(skill.name)} in your message` : 'Turn it on to use it'}
                className="flex-1 min-w-0 flex flex-col items-start text-left border-0 bg-transparent p-0 cursor-pointer disabled:cursor-default"
              >
                <span className={`text-sm truncate max-w-full ${skill.enabled ? 'text-text' : 'text-text-subtle'}`}>
                  <span className="font-mono">{skillMention(skill.name)}</span>
                  {skill.displayName && skill.displayName !== skill.name && <span className="text-text-subtle"> · {skill.displayName}</span>}
                </span>
                {skill.description && <span className="text-xs text-text-muted line-clamp-2">{skill.description}</span>}
              </button>
              <span className="shrink-0 text-xs text-text-subtle">{skill.scope}</span>
              <Switch
                checked={skill.enabled}
                disabled={busy !== null}
                label={`${skill.enabled ? 'Turn off' : 'Turn on'} ${skill.name}`}
                onChange={(on) => { void toggle(skill, on) }}
              />
            </li>
          ))}
        </ul>
      )}
    </Modal>
  )
}
