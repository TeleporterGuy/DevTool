import { describe, expect, it } from 'vitest'
import {
  addFolderToData, folderIndex, moveTasksToFolder, normalizeTaskFolders, removeFolderFromData, renameFolderInData,
  restoreFolderInData, setFolderCollapsedInData, shiftFolderInData
} from '../src/shared/task-folders'
import { LOCAL_SOURCE, changedSources, sliceOf, withSlice } from '../src/shared/projects-sources'
import { createMainStream, type Project, type ProjectsData, type Task } from '../src/shared/types'

const task = (id: string): Task => ({ id, name: id, panes: [] })
const project = (id: string, tasks: string[], host?: string): Project => ({ id, name: id, directory: `/${id}`, streams: [createMainStream(id, tasks.map(task))], ...(host ? { host } : {}) })
const data = (): ProjectsData => ({ projects: [project('p', ['a', 'b']), project('q', ['c'], 'srv')], tags: [], projectOrder: [], pinnedItems: [] })
const filled = (): ProjectsData => addFolderToData(addFolderToData(data(), 'f1', 'Release', ['a', 'c']), 'f2', 'Ideas', ['b'])

describe('task folders', () => {
  it('holds tasks of any project, each in one folder', () => {
    const next = moveTasksToFolder(filled(), ['a', 'b'], 'f2')
    expect(next.taskFolders?.map(f => f.taskIds)).toEqual([['c'], ['b', 'a']])
    expect(folderIndex(next.taskFolders).get('a')).toBe('f2')
  })

  it('takes a task out, and ignores a folder that is gone', () => {
    expect(moveTasksToFolder(filled(), ['a'], null).taskFolders?.[0].taskIds).toEqual(['c'])
    const before = filled()
    expect(moveTasksToFolder(before, ['a'], 'gone')).toBe(before)
  })

  it('renames, folds and reorders; no change keeps the same data', () => {
    const before = filled()
    expect(renameFolderInData(before, 'f1', '  New   name ').taskFolders?.[0].name).toBe('New name')
    expect(renameFolderInData(before, 'f1', '  ')).toBe(before)
    const folded = setFolderCollapsedInData(before, 'f1', true)
    expect(folded.taskFolders?.[0].collapsed).toBe(true)
    expect(setFolderCollapsedInData(folded, 'f1', false).taskFolders?.[0]).not.toHaveProperty('collapsed')
    expect(setFolderCollapsedInData(before, 'f1', false)).toBe(before)
    expect(shiftFolderInData(before, 'f2', -1).taskFolders?.map(f => f.id)).toEqual(['f2', 'f1'])
    expect(shiftFolderInData(before, 'f2', 1)).toBe(before)
  })

  it('undoes a removal in place, without taking back a task filed elsewhere since', () => {
    const before = filled()
    const removed = moveTasksToFolder(removeFolderFromData(before, 'f1'), ['c'], 'f2')
    const back = restoreFolderInData(removed, before.taskFolders![0], 0)
    expect(back.taskFolders?.map(f => [f.id, f.taskIds])).toEqual([['f1', ['a']], ['f2', ['b', 'c']]])
  })

  it('drops tasks that are gone, repeats and malformed folders when stored', () => {
    expect(normalizeTaskFolders([
      { id: 'f1', name: ' R ', taskIds: ['a', 'gone', 'a', 7], collapsed: true },
      { id: 'f1', name: 'Twice', taskIds: [] },
      { id: 'f2', name: '', taskIds: ['a', 'c'] },
      null, { name: 'no id' }
    ], data().projects)).toEqual([
      { id: 'f1', name: 'R', taskIds: ['a'], collapsed: true },
      { id: 'f2', name: 'New folder', taskIds: ['c'] }
    ])
    expect(normalizeTaskFolders(undefined, [])).toEqual([])
  })

  it('is saved with the desktop, never to a server', () => {
    const before = data()
    const next = addFolderToData(before, 'f1', 'Release', ['c'])
    expect(changedSources(before, next)).toEqual([LOCAL_SOURCE])
    expect(sliceOf(next, 'srv').taskFolders).toBeUndefined()
    expect(withSlice(before, LOCAL_SOURCE, sliceOf(next, LOCAL_SOURCE)).taskFolders).toEqual(next.taskFolders)
    // A server's push leaves the desktop's folders alone.
    expect(withSlice(next, 'srv', sliceOf(next, 'srv')).taskFolders).toEqual(next.taskFolders)
  })
})
