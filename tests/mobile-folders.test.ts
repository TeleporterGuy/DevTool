import { describe, expect, it } from 'vitest'
import { mobileFolders, updateFoldersInData } from '../src/main/mobile/folders'
import { mobileTaskTitles, renameTaskInData } from '../src/main/mobile/task-titles'
import { buildInbox, inboxContentKey } from '../src/main/mobile/inbox'
import { findTaskInProject } from '../src/shared/streams'
import type { Project, ProjectsData, TaskFolder } from '../src/shared/types'
import type { FolderUpdateParams } from '../protocol/ts/index.ts'
import { fixtureProject } from './helpers/streams-fixtures'

const project = (id: string, extra: Partial<Project> = {}): Project =>
  fixtureProject({ id, directory: `/src/${id}`, tasks: [{ id: `${id}-1` }, { id: `${id}-2` }], ...extra })

/** This desktop's projects, one hidden from phones, and two of its servers'. */
const SERVER = [project('srv', { host: 's1' }), project('srvhidden', { host: 's1', hideFromMobile: true })]
function data(taskFolders?: TaskFolder[]): ProjectsData {
  const projects = [project('p'), project('hidden', { hideFromMobile: true })]
  return { projects, tags: [], projectOrder: projects.map(p => p.id), pinnedItems: [], ...(taskFolders ? { taskFolders } : {}) }
}
const update = (from: ProjectsData, params: FolderUpdateParams) => updateFoldersInData(from, params, SERVER, 'new')

describe('mobileFolders (SPEC.md §8.35)', () => {
  it('keeps servers\' tasks and leaves hidden ones out', () => {
    const folders = mobileFolders(data([
      { id: 'f1', name: 'Release', taskIds: ['p-1', 'hidden-1', 'srv-1', 'srvhidden-1', 'gone'] },
      { id: 'f2', name: 'Secret client', taskIds: ['hidden-2', 'srvhidden-2'] },
      { id: 'f3', name: 'Later', taskIds: [], collapsed: true }
    ]), SERVER)
    expect(folders).toEqual([
      { id: 'f1', name: 'Release', taskIds: ['p-1', 'srv-1'] },
      { id: 'f3', name: 'Later', taskIds: [], collapsed: true }
    ])
    expect(JSON.stringify(folders)).not.toContain('hidden')
  })

  it('goes into the inbox and its content key, and is absent without folders', () => {
    const lookup = { statusOf: () => null, activityOf: () => null, sinceOf: () => null }
    const build = (folders: Parameters<typeof buildInbox>[11]) =>
      buildInbox(data(), lookup, { id: 'd', name: 'desk' }, 1, undefined, undefined, undefined, undefined, undefined, undefined, undefined, folders)
    const plain = build([])
    expect(plain).not.toHaveProperty('folders')
    const filed = build([{ id: 'f1', name: 'Release', taskIds: ['p-1'] }])
    expect(filed.folders).toEqual([{ id: 'f1', name: 'Release', taskIds: ['p-1'] }])
    expect(inboxContentKey(filed)).not.toBe(inboxContentKey(plain))
  })
})

describe('folder.update', () => {
  const filled = () => data([{ id: 'f1', name: 'Release', taskIds: ['p-1', 'hidden-1'] }, { id: 'f2', name: 'Later', taskIds: ['srv-1'] }, { id: 'fh', name: 'H', taskIds: ['hidden-2'] }])

  it('adds a folder with tasks, moved out of the one they were in', () => {
    const outcome = update(filled(), { action: 'add', name: 'Now', taskIds: ['p-1', 'srv-2'] })
    expect(outcome).toMatchObject({ ok: true, changed: true, folderId: 'new' })
    expect(outcome.ok && outcome.data.taskFolders?.map(f => [f.id, f.taskIds])).toEqual([['f1', ['hidden-1']], ['f2', ['srv-1']], ['fh', ['hidden-2']], ['new', ['p-1', 'srv-2']]])
  })

  it('files a task in and out, and keeps one already there', () => {
    const moved = update(filled(), { action: 'file', taskId: 'srv-1', folderId: 'f1' })
    expect(moved.ok && moved.data.taskFolders?.map(f => f.taskIds)).toEqual([['p-1', 'hidden-1', 'srv-1'], [], ['hidden-2']])
    const out = update(filled(), { action: 'file', taskId: 'p-1' })
    expect(out.ok && out.data.taskFolders?.[0].taskIds).toEqual(['hidden-1'])
    expect(update(filled(), { action: 'file', taskId: 'p-1', folderId: 'f1' })).toMatchObject({ ok: true, changed: false })
    expect(update(filled(), { action: 'file', taskId: 'p-2' })).toMatchObject({ ok: true, changed: false })
  })

  it('renames, and removes keeping the tasks', () => {
    const renamed = update(filled(), { action: 'rename', folderId: 'f1', name: 'Ship' })
    expect(renamed.ok && renamed.data.taskFolders?.[0]).toEqual({ id: 'f1', name: 'Ship', taskIds: ['p-1', 'hidden-1'] })
    const removed = update(filled(), { action: 'remove', folderId: 'f2' })
    expect(removed.ok && removed.data.taskFolders?.map(f => f.id)).toEqual(['f1', 'fh'])
    expect(removed.ok && removed.data.projects).toEqual(filled().projects)
  })

  it('answers not-found for what the phone cannot see', () => {
    const refused: FolderUpdateParams[] = [
      { action: 'rename', folderId: 'fh', name: 'x' }, { action: 'remove', folderId: 'nope' }, { action: 'file', taskId: 'p-1', folderId: 'fh' },
      { action: 'file', taskId: 'hidden-1', folderId: 'f1' }, { action: 'file', taskId: 'srvhidden-1' }, { action: 'add', name: 'x', taskIds: ['p-1', 'nope'] }
    ]
    for (const params of refused) expect(update(filled(), params), JSON.stringify(params)).toMatchObject({ ok: false, code: 'not-found' })
  })
})

describe('task.titles and task.rename (SPEC.md §8.36)', () => {
  const titles = (taskId: string, choices: { ok: true; titles: string[] } | { ok: false; error: string }, claudeOff = false) =>
    mobileTaskTitles({ peek: () => data(), claudeOff: () => claudeOff, choices: async () => choices }, { taskId })

  it('answers the choices, or why there are none', async () => {
    expect(await titles('p-1', { ok: true, titles: ['A', 'B'] })).toEqual({ ok: true, result: { titles: ['A', 'B'] } })
    expect(await titles('p-1', { ok: false, error: 'Nothing was said in this task yet' })).toEqual({ ok: false, code: 'internal', message: 'Nothing was said in this task yet.' })
    expect(await titles('p-1', { ok: true, titles: ['A'] }, true)).toMatchObject({ ok: false, code: 'unsupported' })
    expect(await titles('hidden-1', { ok: true, titles: ['A'] })).toMatchObject({ ok: false, code: 'not-found' })
  })

  it('renames a visible task only', () => {
    const start = data()
    const renamed = renameTaskInData(start, { taskId: 'p-2', name: 'Fix login' })
    expect(renamed.ok && findTaskInProject(renamed.data.projects[0], 'p-2')?.name).toBe('Fix login')
    expect(renamed.ok && renameTaskInData(renamed.data, { taskId: 'p-2', name: 'Fix login' })).toMatchObject({ ok: true, changed: false })
    expect(renameTaskInData(start, { taskId: 'hidden-1', name: 'x' })).toMatchObject({ ok: false, code: 'not-found' })
  })
})
