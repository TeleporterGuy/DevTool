import { spawn, type ChildProcess } from 'child_process'

/** How long a stopped group gets to end by itself before it is killed. */
const KILL_AFTER_MS = 3000

/**
 * Stops a child spawned with `detached: true` (its own process group; ignored
 * on Windows, where the process tree is walked instead) together with
 * everything it started: `git worktree add` writes the files from a child of
 * its own, which would go on writing after its parent is gone. The child's
 * `close` event follows once all of them have let go of its output.
 */
export function stopProcessGroup(child: ChildProcess): void {
  const { pid } = child
  if (!pid) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => child.kill())
    return
  }
  const signal = (name: NodeJS.Signals): void => {
    try {
      process.kill(-pid, name)
    } catch {
      // The whole group is gone already.
    }
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), KILL_AFTER_MS)
  child.once('close', () => clearTimeout(timer))
}
