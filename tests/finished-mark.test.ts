import { describe, expect, it } from 'vitest'
import { FinishedMarks } from '../src/main/finished-mark'
import { projectTasks } from '../src/shared/streams'
import type { ProjectsData, Tab } from '../src/shared/types'
import { fixtureProject, fixtureTask } from './helpers/streams-fixtures'

function setup(type: Tab['type'], status: string | null = null, since = 0) {
  const finished = { at: 100, summary: 'Fixed' }
  const tab: Tab = { id: 'a', type, title: 'Agent' }
  let data: ProjectsData = {
    projects: [fixtureProject({ id: 'p', name: 'P', directory: '/p', tasks: [
      fixtureTask({ id: 't', name: 'T', tabs: { left: [tab, { id: 'sh', type: 'terminal', title: 'sh' }] }, finished }),
      fixtureTask({ id: 'other', name: 'O', tabs: { left: [{ ...tab, id: 'b' }] }, finished })
    ] })],
    tags: [], projectOrder: ['p'], pinnedItems: []
  }
  let commits = 0
  const marks = new FinishedMarks({
    peek: () => data,
    commit: (next) => { data = next; commits += 1 },
    statusOf: () => status,
    sinceOf: () => since
  })
  return { marks, commits: () => commits, marked: () => projectTasks(data.projects[0]).filter(t => t.finished).map(t => t.id) }
}

const prompt = (text: string) => ({ hook_event_name: 'UserPromptSubmit', prompt: text })

describe('FinishedMarks', () => {
  it('a message in the chat clears that task only, once', () => {
    const t = setup('claude-chat')
    t.marks.sent('a')
    t.marks.sent('a')
    expect(t.marked()).toEqual(['other'])
    expect(t.commits()).toBe(1)
  })

  it('a typed prompt in a Claude Code terminal clears it; a background notice and a Stop do not', () => {
    const t = setup('claude')
    t.marks.hook('a', prompt('<task-notification><task-id>1</task-id></task-notification>'))
    t.marks.hook('a', { hook_event_name: 'Stop' })
    expect(t.marked()).toEqual(['t', 'other'])
    t.marks.hook('a', prompt('one more thing'))
    expect(t.marked()).toEqual(['other'])
  })

  it('a Codex terminal clears it on work begun after the mark, not on the turn that made it', () => {
    const same = setup('codex', 'working', 50)
    same.marks.statusChanged('a')
    expect(same.marked()).toContain('t')
    const next = setup('codex', 'working', 150)
    next.marks.statusChanged('sh')
    expect(next.marked()).toContain('t')
    next.marks.statusChanged('a')
    expect(next.marked()).toEqual(['other'])
  })
})
