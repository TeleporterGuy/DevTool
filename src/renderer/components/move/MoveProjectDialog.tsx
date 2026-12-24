import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, Copy } from 'lucide-react'
import {
  isGroupChosen, sameEndpoint,
  type MoveChoices, type MoveEndpoint, type MoveFileGroup, type MoveProbe, type MovePublicKey, type MoveScan, type ProjectMoveTargets
} from '../../../shared/host-move'
import type { Project } from '../../../shared/types'
import { Field, HelperText, LinkBtn, Modal, PrimaryButton } from '../ui'
import ServerFolderList from '../servers/ServerFolderList'
import { endpointKey } from './moveRules'
import { carryingSummary, formatBytes, groupLabel, missingAgentsNote, scanGroups, skippedText, workingNote } from './moveText'

/** Where the project's secrets go: sealed to the target, or left on the source (an older host). */
function secretsText(count: number, travel: boolean, from: string, to: string): string {
  const one = count === 1
  const what = one ? 'The project\'s secret' : `The project's ${count} secrets`
  return travel
    ? `${what} ${one ? 'travels' : 'travel'} encrypted: only ${to} can open ${one ? 'it' : 'them'}.`
    : `${what} ${one ? 'stays' : 'stay'} on ${from}: ${to} needs an update to take ${one ? 'it' : 'them'}.`
}

/** How long the folder field rests before the target checks it. */
export const MOVE_PROBE_DEBOUNCE_MS = 400

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/u, '')
}

function folderName(path: string): string {
  return path.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
}

/** Without a remote the target can reach: send the repository from the source, or let the target reach it. */
type GitChoice = 'send' | 'access'

/**
 * Move to… (plan 2026-11-26, decisions 3, 6, 7): where the project goes (this
 * Mac or a paired server, minus where it is), the folder there (checked as you
 * type: an existing non-empty folder blocks, a move never merges), a preview
 * of what travels with ticks and sizes, and what to do when the target can't
 * reach the git remote. Move starts it and closes: the move goes on in the
 * background, shown over the project in the Inbox and on its map.
 */
export default function MoveProjectDialog({ project, workingTasks = 0, initialTarget, onClose }: {
  project: Project
  /** Tasks of the project whose agent works now: the move waits for their turn to end. */
  workingTasks?: number
  initialTarget?: MoveEndpoint
  onClose: () => void
}): React.ReactElement {
  const [targets, setTargets] = useState<ProjectMoveTargets | null>(null)
  const [targetsError, setTargetsError] = useState<string | null>(null)
  const [target, setTarget] = useState<MoveEndpoint | null>(null)
  const [scan, setScan] = useState<MoveScan | null>(null)
  const [scanError, setScanError] = useState<string | null>(null)
  const [path, setPath] = useState('')
  const pathEdited = useRef(false)
  const [probe, setProbe] = useState<MoveProbe | null>(null)
  const [probeFor, setProbeFor] = useState<string | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [probeNonce, setProbeNonce] = useState(0)
  const [include, setInclude] = useState<ReadonlySet<string>>(() => new Set())
  const [exclude, setExclude] = useState<ReadonlySet<string>>(() => new Set())
  const [listOpen, setListOpen] = useState(false)
  const [gitChoice, setGitChoice] = useState<GitChoice>('send')
  const [publicKey, setPublicKey] = useState<MovePublicKey | null>(null)
  const [keyError, setKeyError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [browsing, setBrowsing] = useState(false)
  const [browsePick, setBrowsePick] = useState('')
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)

  // Where it can go, and what would travel: once, when the dialog opens.
  useEffect(() => {
    let alive = true
    window.api.projectMoveTargets(project.id)
      .then((answer) => {
        if (!alive) return
        setTargets(answer)
        const wanted = initialTarget && answer.targets.find(t => sameEndpoint(t.target, initialTarget) && t.available)
        const first = wanted ?? answer.targets.find(t => t.available)
        if (first) setTarget(first.target)
      })
      .catch((err: unknown) => { if (alive) setTargetsError(errorText(err)) })
    window.api.projectMoveScan(project.id)
      .then((answer) => {
        if (!alive) return
        setScan(answer)
        if (!pathEdited.current) setPath(answer.defaultTarget)
      })
      .catch((err: unknown) => { if (alive) setScanError(errorText(err)) })
    return () => { alive = false }
  }, [project.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const targetKey = target ? endpointKey(target) : null
  const targetOption = targets?.targets.find(t => target && sameEndpoint(t.target, target))
  const targetName = targetOption?.name ?? ''
  const fromName = targets?.fromName ?? 'here'
  const probeKey = targetKey && path.trim() ? `${targetKey}\n${path.trim()}\n${probeNonce}` : null

  // The target checks the folder (and whether it can clone the remote) once typing rests.
  useEffect(() => {
    if (!target || !probeKey || !scan) return
    let alive = true
    const timer = window.setTimeout(() => {
      window.api.projectMoveProbe(project.id, target, path.trim())
        .then((answer) => { if (alive) { setProbe(answer); setProbeFor(probeKey); setProbeError(null) } })
        .catch((err: unknown) => { if (alive) { setProbe(null); setProbeFor(probeKey); setProbeError(errorText(err)) } })
    }, MOVE_PROBE_DEBOUNCE_MS)
    return () => { alive = false; window.clearTimeout(timer) }
  }, [probeKey, !!scan]) // eslint-disable-line react-hooks/exhaustive-deps

  // A fresh target starts the git question over.
  useEffect(() => { setGitChoice('send'); setPublicKey(null); setKeyError(null); setBrowsing(false) }, [targetKey])

  const probed = probeFor === probeKey ? probe : null
  const probing = !!probeKey && probeFor !== probeKey
  const remoteProblem = probed?.remoteReachable === false
  const noRemote = !!scan && scan.git && !scan.cloneRemote
  const fullBundle = noRemote || (remoteProblem && gitChoice === 'send')

  // "Set up git access": the target's own key, to add where the remote lives.
  useEffect(() => {
    if (!remoteProblem || gitChoice !== 'access' || !target || publicKey) return
    let alive = true
    window.api.projectMovePublicKey(target)
      .then((key) => { if (alive) setPublicKey(key) })
      .catch((err: unknown) => { if (alive) setKeyError(errorText(err)) })
    return () => { alive = false }
  }, [remoteProblem, gitChoice, targetKey, publicKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const choices: MoveChoices = useMemo(() => ({
    ...(include.size > 0 ? { include: [...include] } : {}),
    ...(exclude.size > 0 ? { exclude: [...exclude] } : {}),
    ...(fullBundle ? { fullBundle: true } : {})
  }), [include, exclude, fullBundle])

  const toggle = (group: MoveFileGroup): void => {
    const chosen = isGroupChosen(group, choices)
    if (group.skipped) {
      setInclude(prev => { const next = new Set(prev); if (chosen) next.delete(group.id); else next.add(group.id); return next })
    } else {
      setExclude(prev => { const next = new Set(prev); if (chosen) next.add(group.id); else next.delete(group.id); return next })
    }
  }

  const blockers = scan?.blockers ?? []
  const folderProblem = probed?.folderProblem ?? null
  const gitReady = !remoteProblem || gitChoice === 'send'
  const canMove = !!target && !!scan && blockers.length === 0 && !!probed && !folderProblem && gitReady && !starting && !!path.trim()

  const start = (): void => {
    if (!target || !canMove) return
    setStarting(true)
    setStartError(null)
    window.api.projectMoveStart(project.id, target, {
      targetPath: path.trim(),
      choices: { ...(include.size > 0 ? { include: [...include] } : {}), ...(exclude.size > 0 ? { exclude: [...exclude] } : {}) },
      ...(fullBundle ? { fullBundle: true } : {})
    })
      .then(() => onClose())
      .catch((err: unknown) => {
        setStartError(errorText(err))
        setStarting(false)
      })
  }

  const browse = async (): Promise<void> => {
    if (!target) return
    if (target.kind === 'server') { setBrowsing(open => !open); return }
    const picked = await window.api.pickDirectory().catch(() => null)
    if (picked) { pathEdited.current = true; setPath(`${picked.replace(/[\\/]+$/, '')}/${folderName(project.directory)}`) }
  }

  const groups = scan ? scanGroups(scan) : []
  const skippedLine = skippedText(groups.filter(group => group.skipped && !isGroupChosen(group, choices)), targetName || 'the other side')
  const agentsNote = scan && probed ? missingAgentsNote(scan, probed, targetName) : null
  const working = workingNote(workingTasks)
  // The pack lands next to the clone: twice what travels is the least it needs.
  const lowDisk = scan && probed?.freeBytes != null && probed.freeBytes < (scan.deltaBytes + (fullBundle ? scan.fullBundleBytes : 0)) * 2
    ? `${targetName} has ${formatBytes(probed.freeBytes)} free, which may not be enough.`
    : null

  const footer = (
    <>
      <LinkBtn onClick={onClose}>Cancel</LinkBtn>
      <PrimaryButton onClick={start} disabled={!canMove}>{starting ? 'Starting…' : targetName ? `Move to ${targetName}` : 'Move'}</PrimaryButton>
    </>
  )

  return (
    <Modal title={`Move ${project.name} to…`} onClose={onClose} width="w-[600px]" footer={footer}>
      {targetsError && <Problem testId="move-targets-error">{targetsError}</Problem>}
      {targets?.blocker && <Problem testId="move-blocker">{targets.blocker}</Problem>}

      {/* Where to */}
      <section className="flex flex-col gap-1.5" aria-label="Where it goes">
        <div className="text-base text-text">Where to</div>
        {!targets && !targetsError && <Checking>Looking for places it can go…</Checking>}
        {targets && targets.targets.length === 0 && (
          <HelperText>There is nowhere else to move it yet. Pair a DevTool server in Settings › Hosts.</HelperText>
        )}
        {targets && targets.targets.length > 0 && (
          <div className="flex flex-col rounded-lg border border-border overflow-hidden" role="radiogroup" aria-label="Where it goes" data-testid="move-targets">
            {targets.targets.map((option) => {
              const selected = !!target && sameEndpoint(option.target, target)
              return (
                <button
                  key={endpointKey(option.target)}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!option.available}
                  title={option.reason}
                  onClick={() => setTarget(option.target)}
                  className={`flex items-center gap-2.5 px-3 py-2 text-left border-0 border-b border-hair last:border-b-0 ${option.available ? 'cursor-pointer' : 'cursor-default opacity-55'} ${selected ? 'bg-sel' : 'bg-transparent enabled:hover:bg-field'}`}
                  data-testid={`move-target-${endpointKey(option.target)}`}
                >
                  <span className={`w-3 h-3 rounded-full border shrink-0 ${selected ? 'border-accent bg-accent shadow-[inset_0_0_0_2px_var(--color-surface)]' : 'border-border'}`} />
                  <span className="flex flex-col min-w-0">
                    <span className="text-base text-text truncate">{option.name}</span>
                    <span className="text-sm text-text-muted truncate">{option.reason ?? (option.target.kind === 'local' ? 'This computer' : 'DevTool server · online')}</span>
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* The folder there */}
      {target && (
        <section className="flex flex-col gap-1.5" aria-label="Folder">
          <div className="text-base text-text">Folder on {targetName}</div>
          <div className="flex gap-2">
            <Field
              className="flex-1 font-mono"
              aria-label="Folder on the target"
              value={path}
              placeholder="~/projects/name"
              onChange={(e) => { pathEdited.current = true; setPath(e.target.value) }}
              data-testid="move-path"
            />
            <button
              type="button"
              className="h-(--ctl-h) px-2.5 rounded-md bg-field text-text-muted hover:text-text border border-border cursor-pointer text-base"
              onClick={() => { void browse() }}
              title={`Pick the folder to put it in on ${targetName}`}
            >…</button>
          </div>
          {browsing && target.kind === 'server' && (
            <div className="flex flex-col gap-2">
              <ServerFolderList serverId={target.serverId} initialDir="" onListing={(listing) => setBrowsePick(listing.path)} />
              <div className="flex items-center justify-end gap-3">
                <LinkBtn onClick={() => setBrowsing(false)}>Cancel</LinkBtn>
                <PrimaryButton
                  disabled={!browsePick}
                  onClick={() => {
                    pathEdited.current = true
                    setPath(`${browsePick.replace(/[\\/]+$/, '')}/${folderName(project.directory)}`)
                    setBrowsing(false)
                  }}
                >Put it in this folder</PrimaryButton>
              </div>
            </div>
          )}
          {probing && <Checking>Checking the folder on {targetName}…</Checking>}
          {!probing && probeError && <Problem testId="move-probe-error">{probeError}</Problem>}
          {!probing && folderProblem && (
            <Problem testId="move-folder-problem">{/\bChoose\b/.test(folderProblem) ? folderProblem : `${folderProblem} Choose another folder.`}</Problem>
          )}
          {!probing && probed && !folderProblem && (
            <HelperText><span data-testid="move-folder-ok">{probed.folderExists ? `${probed.targetDir} is empty: it goes there.` : `It goes to ${probed.targetDir}.`}</span></HelperText>
          )}
          {lowDisk && <HelperText><span className="text-warn">{lowDisk}</span></HelperText>}
        </section>
      )}

      {/* What travels */}
      <section className="flex flex-col gap-1.5" aria-label="What travels">
        {!scan && !scanError && <Checking>Looking at what has to travel…</Checking>}
        {scanError && <Problem testId="move-scan-error">{scanError}</Problem>}
        {blockers.map(blocker => <Problem key={blocker} testId="move-scan-blocker">{blocker}</Problem>)}
        {scan && (
          <>
            <div className="text-base text-text" data-testid="move-summary">{carryingSummary(scan, choices)}</div>
            <HelperText>
              {scan.cloneRemote && !fullBundle ? `The rest ${targetName || 'the target'} clones from ${scan.cloneRemote.name}. ` : ''}Every task, chat and note keeps its place.
            </HelperText>
            {skippedLine && <HelperText><span data-testid="move-skipped">{skippedLine}</span></HelperText>}
            {groups.length > 0 && (
              <div className="flex flex-col">
                <button
                  type="button"
                  className="self-start flex items-center gap-1 bg-transparent border-0 p-0 py-1 text-sm text-text-muted hover:text-text cursor-pointer"
                  aria-expanded={listOpen}
                  onClick={() => setListOpen(open => !open)}
                  data-testid="move-files-toggle"
                >
                  <ChevronRight size={13} className={`transition-transform duration-(--motion-fast) ${listOpen ? 'rotate-90' : ''}`} />
                  Choose the files outside git ({groups.length})
                </button>
                {listOpen && (
                  <div className="flex flex-col max-h-[220px] overflow-y-auto rounded-md border border-border bg-field" data-testid="move-files">
                    {groups.map(group => (
                      <label key={group.id} className="flex items-center gap-2 px-2.5 py-1.5 text-sm border-b border-hair last:border-b-0 cursor-pointer hover:bg-surface-3">
                        <input
                          type="checkbox"
                          className="accent-(--color-accent) shrink-0"
                          checked={isGroupChosen(group, choices)}
                          onChange={() => toggle(group)}
                          aria-label={groupLabel(group)}
                        />
                        <span className="font-mono text-text truncate" title={group.path}>{groupLabel(group)}</span>
                        {group.skipped && <span className="text-2xs text-text-subtle shrink-0">{group.skipped === 'too-large' ? 'too big' : 'rebuildable'}</span>}
                        <span className="ml-auto text-text-muted tabular-nums shrink-0">{formatBytes(group.bytes)}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
            {scan.warnings.map(warning => <HelperText key={warning}><span className="text-warn" data-testid="move-warning">{warning}</span></HelperText>)}
            {!!scan.secretCount && targetOption?.secrets && (
              <HelperText>
                <span className={targetOption.secrets === 'stay' ? 'text-warn' : undefined} data-testid="move-secrets">
                  {secretsText(scan.secretCount, targetOption.secrets === 'travel', fromName, targetName)}
                </span>
              </HelperText>
            )}
            {scan.missingSessions.length > 0 && (
              <HelperText>{scan.missingSessions.length === 1 ? 'One chat has' : `${scan.missingSessions.length} chats have`} no history on {fromName}: {scan.missingSessions.length === 1 ? 'it starts' : 'they start'} fresh there.</HelperText>
            )}
          </>
        )}
      </section>

      {/* Git: the target clones the remote itself, unless it can't */}
      {scan && noRemote && (
        <HelperText><span data-testid="move-no-remote">It has no git remote, so the whole repository goes from {fromName} ({formatBytes(scan.fullBundleBytes)}).</span></HelperText>
      )}
      {scan && probed && remoteProblem && (
        <section className="flex flex-col gap-1.5" aria-label="Git access" data-testid="move-git-access">
          <div className="text-base text-text">{targetName} can't reach {scan.cloneRemote?.url ?? 'the git remote'}</div>
          {probed.remoteError && <div className="text-sm text-text-subtle font-mono truncate" title={probed.remoteError}>{probed.remoteError}</div>}
          <div className="flex flex-col rounded-lg border border-border overflow-hidden" role="radiogroup" aria-label="Git access">
            <GitOption
              selected={gitChoice === 'send'}
              label={`Send the repo from ${fromName} (${formatBytes(scan.fullBundleBytes)})`}
              detail="The whole history travels through this Mac. Nothing to set up."
              onPick={() => setGitChoice('send')}
              testId="move-git-send"
            />
            <GitOption
              selected={gitChoice === 'access'}
              label={`Set up git access on ${targetName}`}
              detail="Let it clone the remote itself: faster for a big repository."
              onPick={() => setGitChoice('access')}
              testId="move-git-access-option"
            />
          </div>
          {gitChoice === 'access' && (
            <div className="flex flex-col gap-1.5 pl-1" data-testid="move-public-key">
              {!publicKey && !keyError && <Checking>Getting {targetName}'s key…</Checking>}
              {keyError && <Problem testId="move-key-error">{keyError}</Problem>}
              {publicKey && (
                <>
                  <HelperText>Add this key to the repository as a deploy key (or to your GitHub account), then check again.</HelperText>
                  <div className="flex items-start gap-2">
                    <code className="flex-1 min-w-0 px-2 py-1.5 rounded-md bg-field border border-border text-xs text-text font-mono break-all select-text" data-testid="move-key-text">{publicKey.publicKey}</code>
                    <button
                      type="button"
                      className="shrink-0 flex items-center gap-1 h-7 px-2 rounded-md bg-field border border-border text-sm text-text-muted hover:text-text cursor-pointer"
                      onClick={() => { void window.api.clipboardWriteText(publicKey.publicKey).then(() => setCopied(true)) }}
                      data-testid="move-key-copy"
                    >
                      {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </>
              )}
              <span className="self-start"><LinkBtn onClick={() => setProbeNonce(n => n + 1)}>Check again</LinkBtn></span>
            </div>
          )}
        </section>
      )}
      {scan && probed && !remoteProblem && probed.remoteReachable && scan.cloneRemote && (
        <HelperText><span data-testid="move-remote-ok">{targetName} clones it from {scan.cloneRemote.name}.</span></HelperText>
      )}
      {agentsNote && <HelperText><span data-testid="move-agents-note">{agentsNote}</span></HelperText>}

      {working && <HelperText><span data-testid="move-working">{working}</span></HelperText>}
      {startError && <Problem testId="move-start-error">{startError}</Problem>}
    </Modal>
  )
}

function GitOption({ selected, label, detail, onPick, testId }: {
  selected: boolean
  label: string
  detail: string
  onPick: () => void
  testId: string
}): React.ReactElement {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onPick}
      className={`flex items-center gap-2.5 px-3 py-2 text-left border-0 border-b border-hair last:border-b-0 cursor-pointer ${selected ? 'bg-sel' : 'bg-transparent hover:bg-field'}`}
      data-testid={testId}
    >
      <span className={`w-3 h-3 rounded-full border shrink-0 ${selected ? 'border-accent bg-accent shadow-[inset_0_0_0_2px_var(--color-surface)]' : 'border-border'}`} />
      <span className="flex flex-col min-w-0">
        <span className="text-base text-text">{label}</span>
        <span className="text-sm text-text-muted">{detail}</span>
      </span>
    </button>
  )
}

function Checking({ children }: { children: React.ReactNode }): React.ReactElement {
  return <div className="text-sm text-text-muted flex items-center gap-2"><span className="w-1.5 h-1.5 rounded-full bg-accent status-pulse" />{children}</div>
}

function Problem({ children, testId }: { children: React.ReactNode; testId?: string }): React.ReactElement {
  return <HelperText><span className="text-danger" data-testid={testId}>{children}</span></HelperText>
}
