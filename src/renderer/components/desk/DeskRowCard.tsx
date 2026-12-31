import React from 'react'
import type { GitDiffSummary } from '../../../shared/types'
import { useAllTabStatuses, useAllTabStatusSince } from '../../context/TabStatusContext'
import { autopilotActive } from '../../../shared/autopilot'
import { childProgress, childProgressLine, statusFrom, waitingOnChildren, type DelegationTree } from '../../../shared/delegation'
import type { InboxEntry } from '../inbox'
import { taskAgentLabel, taskStatusChip } from '../taskHeaderState'
import { TIP } from './DeskProjectMap'
import { Fact, TaskHoverDetails } from './GraphHoverCard'
import TaskUsageChart from './TaskUsageChart'

/** Everything an inbox row leaves out: what its agent does or last said, where it works, its load, and the rest. */
export default function DeskRowCard({ entry, diff, folder, pinned, offline, tree, now }: {
  entry: InboxEntry
  diff: GitDiffSummary | undefined
  /** The folder it is in. */
  folder: string | undefined
  pinned: boolean
  /** Its project's DevTool server isn't online. */
  offline: boolean
  tree: DelegationTree
  now: number
}): React.ReactElement {
  const { project, stream, task } = entry
  const statuses = useAllTabStatuses()
  const since = useAllTabStatusSince()
  const statusOf = statusFrom(statuses)
  const chip = taskStatusChip(task, statuses, since, now, waitingOnChildren(tree, task, statusOf))
  const tone = chip?.tone ?? 'quiet'
  const agent = taskAgentLabel(task)
  const progress = childProgress(tree, task, statusOf)
  return (<>
    <TaskHoverDetails
      task={task}
      status={{ label: `${chip?.label ?? 'Open'}${agent ? ` · ${agent}` : ''}`, dot: TIP[tone].dot, text: TIP[tone].text }}
      statuses={statuses}
      diff={diff}
      progress={progress ? childProgressLine(progress) : null}
      now={now}
      place={`${project.name} › ${stream.name}`}
      facts={<>
        {offline && <Fact label="Server">offline</Fact>}
        {folder && <Fact label="Folder">{folder}</Fact>}
        {pinned && <Fact label="Pinned">stays in the Inbox while it works</Fact>}
        {autopilotActive(task) && <Fact label="Autopilot">takes it to Done by itself</Fact>}
      </>}
    />
    {!offline && <TaskUsageChart task={task} />}
  </>)
}
