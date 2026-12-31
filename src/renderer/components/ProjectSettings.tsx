import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AI_TAB_TYPES, AI_TAB_META, isRemoteProject, isShellCommandProject } from '../../shared/types'
import { featureAvailable } from '../../shared/project-features'
import { canOfferMove } from './move/moveRules'
import { useMoveFreeze } from '../projectMoves'
import type { MoveEndpoint } from '../../shared/host-move'
import { canHaveMainTaskWorktrees, findMainStream } from '../../shared/streams'
import type { Project, AiTabType, RunCommand, ShellCommandConfig } from '../../shared/types'
import { autopilotSupported } from '../../shared/autopilot'
import { automaticReview, enabledAgents, normalizeReview, reviewersText, type ReviewSettings } from '../../shared/review'
import ReviewPicker from './desk/ReviewPicker'
import { projectRunCommands } from '../../shared/stream-run'
import RunCommandsEditor, { cleanRunCommandDrafts, runCommandDraftsProblem } from './RunCommandsEditor'
import {
  condaEnvFromSelection,
  condaSavedOptionLabel,
  condaSavedOptionVisible,
  condaSelectValue,
  type CondaEnvInfo
} from '../../shared/conda'
import { useApp } from '../context/AppContext'
import { useHostPlatform } from '../hostPlatform'
import { useServersState } from '../serversState'
import { hostChoicesFor, listHosts, projectHostKey } from '../hosts'
import ServerFolderList from './servers/ServerFolderList'
import TagPicker from './TagPicker'
import ProjectSecrets from './ProjectSecrets'
import { Modal, SetBlock, Field, HelperText, LinkBtn, PrimaryButton, Switch } from './ui'
import ThemedSelect from './ThemedSelect'
import {
  dashboardIconUrl,
  fetchDashboardIconsMetadata,
  searchDashboardIcons,
  type DashboardIconsMetadata,
} from './dashboardIcons'

interface Props {
  project: Project
  onSave: (payload: {
    aiToolArgs: Partial<Record<AiTabType, string>>
    emoji?: string
    icon?: string
    tagIds?: string[]
    directory?: string
    condaEnvName?: string
    condaEnvPrefix?: string
    hideFromMobile?: true
    /** New tasks in `main` get worktrees of their own; absent where the project can't have them. */
    mainTaskWorktrees?: boolean
    /** Saved as the project's list; `runCommand` (older data) is cleared alongside. */
    runCommands?: RunCommand[]
    runCommand?: string
    /** Who reviews its tasks before Autopilot lands them; undefined: automatic. */
    review?: ReviewSettings
    /** A custom-shell project switched to another shell host (the Host field). */
    shellCommand?: ShellCommandConfig
  }) => void
  onClose: () => void
  /** Move to… (preselecting `target` when the Host field picked one). */
  onMove?: (target?: MoveEndpoint) => void
}

export default function ProjectSettings({ project, onSave, onClose, onMove }: Props): React.ReactElement {
  const { effectiveTheme, tags, addTag, projects, config } = useApp()
  const servers = useServersState()
  const moving = useMoveFreeze(project.id)
  const canMove = !!onMove && canOfferMove(project) && !moving
  // The host is one field, picked from Settings › Hosts' list (`hosts.ts`).
  const hostChoices = useMemo(
    () => hostChoicesFor(project, listHosts(projects, servers.servers, {}, config?.hosts), canMove),
    [project, projects, servers, config?.hosts, canMove]
  )
  const [hostKey, setHostKey] = useState(() => projectHostKey(project))
  const pickedHost = hostChoices.find(host => host.key === hostKey)
  const [args, setArgs] = useState<Partial<Record<AiTabType, string>>>(
    project.aiToolArgs ?? {}
  )
  const [emoji, setEmoji] = useState(project.emoji ?? '')
  const [icon, setIcon] = useState(project.icon ?? '')
  const [iconQuery, setIconQuery] = useState('')
  const [iconMetadata, setIconMetadata] = useState<DashboardIconsMetadata | null>(null)
  const [iconError, setIconError] = useState<string | null>(null)
  const [showSuggestions, setShowSuggestions] = useState(false)
  const [tagIds, setTagIds] = useState<string[]>(project.tagIds ?? [])
  const [directory, setDirectory] = useState(project.directory)
  // Conda envs and folders are the project's host's: a DevTool server's, or this desktop's.
  const platform = useHostPlatform(project.host)
  const [condaValue, setCondaValue] = useState(() => condaSelectValue(project, [], platform))
  /** Browse… on a server project: its folders, picked inline (there is no native dialog for them). */
  const [browsingServer, setBrowsingServer] = useState(false)
  const [serverPick, setServerPick] = useState('')
  const [condaEnvs, setCondaEnvs] = useState<CondaEnvInfo[]>([])
  const [condaError, setCondaError] = useState<string | null>(null)
  const [condaLoading, setCondaLoading] = useState(false)
  const [hideFromMobile, setHideFromMobile] = useState(!!project.hideFromMobile)
  const canMainTaskWorktrees = canHaveMainTaskWorktrees(project)
  const [mainTaskWorktrees, setMainTaskWorktrees] = useState(() => !!findMainStream(project)?.taskWorktrees)
  const [runCommands, setRunCommands] = useState<RunCommand[]>(() => projectRunCommands(project))
  const [review, setReview] = useState<ReviewSettings | null>(() => (project.review ? normalizeReview(project.review) : null))
  const reviewAgents = enabledAgents(config)
  const runCommandsProblem = runCommandDraftsProblem(runCommands)
  const suggestionsRef = useRef<HTMLDivElement>(null)
  const canEditDirectory = !isRemoteProject(project) && !isShellCommandProject(project)
    && featureAvailable(project, 'project-settings-local')
  const canPickConda = canEditDirectory

  useEffect(() => {
    let cancelled = false
    fetchDashboardIconsMetadata()
      .then((m) => { if (!cancelled) setIconMetadata(m) })
      .catch((e) => { if (!cancelled) setIconError(e instanceof Error ? e.message : 'Failed to load icons') })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!canPickConda) return
    let cancelled = false
    setCondaLoading(true)
    window.api.condaListEnvs(project.id)
      .then((result) => {
        if (cancelled) return
        setCondaEnvs(result.envs)
        // Map a name-only saved value onto a unique live prefix when the list arrives.
        setCondaValue((current) =>
          condaSelectValue(
            condaEnvFromSelection(current, result.envs),
            result.envs,
            platform
          )
        )
        if (result.error && result.envs.length === 0) {
          setCondaError(result.error)
        } else if (!result.executable && result.envs.length === 0) {
          setCondaError('No conda or micromamba install found.')
        } else {
          setCondaError(null)
        }
      })
      .catch((e) => {
        if (!cancelled) setCondaError(e instanceof Error ? e.message : 'Failed to list conda envs')
      })
      .finally(() => {
        if (!cancelled) setCondaLoading(false)
      })
    return () => { cancelled = true }
  }, [canPickConda, project.id, platform])

  const suggestions = useMemo(() => {
    if (!iconMetadata || !iconQuery.trim()) return []
    return searchDashboardIcons(iconMetadata, iconQuery, 12)
  }, [iconMetadata, iconQuery])

  const previewUrl = useMemo(
    () => dashboardIconUrl(icon, { theme: effectiveTheme, metadata: iconMetadata ?? undefined }),
    [icon, effectiveTheme, iconMetadata],
  )

  const handleSave = () => {
    const cleanedDirectory = directory.trim()
    if (canEditDirectory && !cleanedDirectory) return

    const cleaned: Partial<Record<AiTabType, string>> = {}
    for (const tool of AI_TAB_TYPES) {
      const val = args[tool]?.trim()
      if (val) cleaned[tool] = val
    }
    const updates: Parameters<Props['onSave']>[0] = {
      aiToolArgs: cleaned,
      emoji: emoji.trim() || undefined,
      icon: icon.trim() || undefined,
      tagIds,
      // Explicit undefined so turning it back off clears the stored flag.
      hideFromMobile: hideFromMobile ? true : undefined,
    }
    if (!isShellCommandProject(project)) {
      const list = cleanRunCommandDrafts(runCommands)
      updates.runCommands = list.length > 0 ? list : undefined
      updates.runCommand = undefined
    }
    if (canEditDirectory) updates.directory = cleanedDirectory
    if (autopilotSupported(project)) updates.review = review ?? undefined
    if (canMainTaskWorktrees) updates.mainTaskWorktrees = mainTaskWorktrees
    if (pickedHost?.kind === 'shell' && pickedHost.command && pickedHost.key !== projectHostKey(project)) {
      updates.shellCommand = { command: pickedHost.command }
    }
    if (canPickConda) {
      const selected = condaEnvFromSelection(condaValue, condaEnvs)
      updates.condaEnvName = selected.condaEnvName
      updates.condaEnvPrefix = selected.condaEnvPrefix
    }
    onSave(updates)
    onClose()
  }

  const handlePickDirectory = async () => {
    if (project.host) {
      setBrowsingServer(open => !open)
      return
    }
    const picked = await window.api.pickDirectory().catch(() => null)
    if (picked) setDirectory(picked)
  }

  const pickSuggestion = (slug: string) => {
    setIcon(slug)
    setIconQuery('')
    setShowSuggestions(false)
  }

  return (
    <Modal
      title="Project Settings"
      onClose={onClose}
      footer={<PrimaryButton onClick={handleSave} disabled={(canEditDirectory && !directory.trim()) || !!runCommandsProblem}>Save</PrimaryButton>}
    >
      <SetBlock label="Host">
        <ThemedSelect
          className="w-full"
          aria-label="Host"
          value={hostKey}
          disabled={hostChoices.length < 2}
          options={hostChoices.map(host => ({ value: host.key, label: (host.kind === 'server' || host.kind === 'mac') && host.key !== projectHostKey(project) ? `${host.label} · move there…` : host.label }))}
          onChange={(key) => {
            const host = hostChoices.find(h => h.key === key)
            // Another host: Move to… carries the project there; nothing changes here.
            if (host && key !== projectHostKey(project) && (host.kind === 'server' || host.kind === 'mac')) {
              onMove?.(host.kind === 'mac' ? { kind: 'local' } : { kind: 'server', serverId: host.server!.id })
              return
            }
            setHostKey(key)
          }}
        />
        <HelperText>
          {project.ssh
            ? <>On <span className="font-mono">{project.ssh.username}@{project.ssh.host}:{project.ssh.port}</span> in <span className="font-mono">{project.ssh.remoteDir || '~'}</span>.{hostChoices.length > 1 ? ' Pick a DevTool server to move it there.' : ''}</>
            : isShellCommandProject(project)
              ? hostKey !== projectHostKey(project) ? 'New terminals use the other shell once you save; open ones keep theirs.' : <>Terminals open with <span className="font-mono">{project.shellCommand?.command}</span>.</>
              : moving ? `${moving}. Its tasks wait until it is there.`
                : canMove ? 'Its tasks, worktrees and tabs live on this host. Pick another one to move it there.'
                  : 'Its tasks, worktrees and tabs live on this host.'}
        </HelperText>
      </SetBlock>

      {canEditDirectory && (
        <SetBlock label="Folder">
          <div className="flex gap-2">
            <Field
              className="flex-1"
              value={directory}
              onChange={(e) => setDirectory(e.target.value)}
              placeholder="/path/to/project"
            />
            <button
              type="button"
              className="h-(--ctl-h) px-2.5 rounded-md bg-field text-text-muted hover:text-text border border-border cursor-pointer text-base"
              onClick={handlePickDirectory}
              title="Browse"
            >
              …
            </button>
          </div>
          {browsingServer && project.host && (
            <div className="flex flex-col gap-2 mt-2">
              <ServerFolderList serverId={project.host} initialDir={directory.trim()} onListing={(listing) => setServerPick(listing.path)} />
              <div className="flex items-center justify-end gap-3">
                <LinkBtn onClick={() => setBrowsingServer(false)}>Cancel</LinkBtn>
                <PrimaryButton
                  disabled={!serverPick}
                  onClick={() => {
                    setDirectory(serverPick)
                    setBrowsingServer(false)
                  }}
                >Use this folder</PrimaryButton>
              </div>
            </div>
          )}
          <HelperText>Update this when the project folder is moved.</HelperText>
        </SetBlock>
      )}

      {/* Move to… also when Host has nothing to pick: an SSH box's server can be installed from it. */}
      {onMove && canOfferMove(project) && (
        <SetBlock label="Move">
          <div className="flex items-center justify-between gap-3">
            <HelperText>
              {moving ? `${moving}.`
                : project.ssh ? `Run this project on a DevTool server on ${project.ssh.host}. Its terminals and agents keep running while this computer sleeps.`
                  : 'Carry it to this Mac or a DevTool server, with its worktrees, uncommitted work and agent chats.'}
            </HelperText>
            <span className="shrink-0"><LinkBtn disabled={!!moving} onClick={() => onMove()}>Move to…</LinkBtn></span>
          </div>
        </SetBlock>
      )}

      {canPickConda && (
        <SetBlock label="Conda environment">
          <ThemedSelect
            className="w-full"
            value={condaValue}
            onChange={setCondaValue}
            disabled={condaLoading}
            aria-label="Conda environment"
            options={[
              { value: '', label: 'None (default PATH)' },
              ...(condaSavedOptionVisible(condaValue, condaEnvs)
                ? [{ value: condaValue, label: condaSavedOptionLabel(condaValue, project.condaEnvName) }]
                : []),
              ...condaEnvs.map((env) => ({ value: env.prefix, label: env.name }))
            ]}
          />
          <HelperText>
            {condaLoading
              ? 'Looking for conda envs…'
              : condaError
                ? condaError
                : 'Save, then open a new tab — already-open tabs keep their env. New terminals run conda activate after login so conda init cannot leave you on base. Pi tasks get the same env on PATH. Create or delete envs with conda itself.'}
          </HelperText>
        </SetBlock>
      )}

      <SetBlock label="Dashboard icon">
        <div className="flex items-center gap-2.5 relative">
          <div className="size-(--ctl-h-lg) rounded-md border border-border bg-field flex items-center justify-center shrink-0 overflow-hidden">
            {previewUrl ? (
              <img
                src={previewUrl}
                alt=""
                className="w-6 h-6 object-contain"
                onError={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'hidden' }}
                onLoad={(e) => { (e.currentTarget as HTMLImageElement).style.visibility = 'visible' }}
              />
            ) : emoji ? (
              <span className="text-lg leading-none">{emoji}</span>
            ) : (
              <span className="text-text-subtle text-2xs">none</span>
            )}
          </div>
          <div className="flex-1 flex flex-col gap-1 min-w-0">
            <Field
              value={icon}
              onChange={(e) => { setIcon(e.target.value); setIconQuery(e.target.value); setShowSuggestions(true) }}
              onFocus={() => setShowSuggestions(true)}
              onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
              placeholder="slug (e.g. vscode) or full URL"
            />
            <span className="text-xs text-text-subtle">
              Search icons at{' '}
              <a
                href="https://dashboardicons.com/"
                target="_blank"
                rel="noreferrer"
                className="underline hover:text-text"
              >
                dashboardicons.com
              </a>
              {iconError && <span className="ml-2 text-text-muted">({iconError})</span>}
            </span>
          </div>
          {showSuggestions && suggestions.length > 0 && (
            <div
              ref={suggestionsRef}
              className="absolute left-[42px] right-0 top-[32px] z-(--z-popover) max-h-60 overflow-y-auto rounded-lg border border-border bg-surface shadow-pop p-1"
            >
              {suggestions.map((hit) => {
                const url = dashboardIconUrl(hit.slug, { theme: effectiveTheme, metadata: iconMetadata ?? undefined })
                return (
                  <button
                    key={hit.slug}
                    type="button"
                    onMouseDown={(e) => { e.preventDefault(); pickSuggestion(hit.slug) }}
                    className="w-full flex items-center gap-2 rounded-md px-2 py-1 text-left bg-transparent border-0 cursor-pointer hover:bg-sel text-text text-base"
                  >
                    {url && <img src={url} alt="" className="w-4 h-4 object-contain shrink-0" />}
                    <span className="truncate">{hit.slug}</span>
                    {hit.matchedAlias && (
                      <span className="text-text-subtle text-xs truncate">— {hit.matchedAlias}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </SetBlock>

      <TagPicker
        selectedTagIds={tagIds}
        onChange={setTagIds}
        allTags={tags}
        onEnsureTag={addTag}
      />

      <SetBlock label="Emoji (fallback)">
        <Field
          className="w-20"
          value={emoji}
          onChange={(e) => setEmoji(e.target.value.slice(0, 4))}
          placeholder="e.g. 📁"
        />
      </SetBlock>

      <SetBlock label="AI tool arguments">
        <div className="flex flex-col gap-1.5">
          {AI_TAB_TYPES.map((tool) => (
            <div key={tool} className="flex items-center gap-2.5">
              <span className="text-base text-text min-w-[90px] shrink-0">{AI_TAB_META[tool].label}</span>
              <Field
                className="flex-1"
                value={args[tool] ?? ''}
                onChange={(e) => setArgs({ ...args, [tool]: e.target.value })}
                placeholder="e.g. --model sonnet"
              />
            </div>
          ))}
        </div>
        <HelperText>Extra CLI arguments passed when the tool starts in this project.</HelperText>
      </SetBlock>

      {!isShellCommandProject(project) && (
        <SetBlock label="Commands">
          <RunCommandsEditor
            value={runCommands}
            onChange={setRunCommands}
            suggest={isRemoteProject(project) ? undefined : (current) => window.api.runCommandsSuggest(project.id, undefined, current)}
          />
          <HelperText>
            {runCommandsProblem
              ?? <>Install, run, run with another profile: each runs on its own from a stream&apos;s folder or a task&apos;s worktree, picked from Run on the stream&apos;s row or menu. A stream can add its own, or replace one by using the same name.</>}
          </HelperText>
        </SetBlock>
      )}

      {canMainTaskWorktrees && (
        <SetBlock label="Worktrees on main" divider>
          <div className="flex items-center justify-between gap-3">
            <HelperText>
              Each new task in main gets its own worktree, branched off the branch the project folder is on. Done lands it back into the project folder. Tasks already in main stay in the folder.
            </HelperText>
            <Switch checked={mainTaskWorktrees} onChange={setMainTaskWorktrees} />
          </div>
        </SetBlock>
      )}

      {autopilotSupported(project) && (
        <SetBlock label="Review before landing" divider>
          <div className="flex items-center justify-between gap-3">
            <HelperText>
              {review
                ? review.reviewers.length > 0
                  ? 'Tasks on Autopilot that an agent or a plan starts are reviewed by these, in this order. Findings go back to the task’s agent to fix, and the review runs again.'
                  : 'Nobody reviews: these tasks land as soon as their agent is done.'
                : `Automatic: an agent that didn’t write the code reviews tasks that an agent or a plan starts. For Claude’s that is ${reviewersText(automaticReview('claude', reviewAgents).reviewers)}.`}
            </HelperText>
            <Switch checked={review !== null} onChange={(on) => setReview(on ? automaticReview('claude', reviewAgents) : null)} />
          </div>
          {review && <ReviewPicker value={review} agents={reviewAgents} onChange={setReview} />}
        </SetBlock>
      )}

      <ProjectSecrets project={project} />

      <SetBlock label="Hide from mobile" divider>
        <div className="flex items-center justify-between gap-3">
          <HelperText>Paired phones won&apos;t see this project or its tasks.</HelperText>
          <Switch checked={hideFromMobile} onChange={setHideFromMobile} />
        </div>
      </SetBlock>
    </Modal>
  )
}
