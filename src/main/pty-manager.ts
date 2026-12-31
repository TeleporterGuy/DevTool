import * as pty from 'node-pty'
import type { CondaEnvInfo } from '../shared/conda'
import { getShellEnv } from './shell-env'

interface PtyInstance {
  process: pty.IPty
  projectDir: string
  /** Unix: keeps the PTY open while it is held back. */
  hold: PtyHold | null
}

/** The read side node-pty keeps to itself. */
interface PtySocket {
  destroy: (...args: unknown[]) => unknown
  destroyed: boolean
}

/** What node-pty gives the end of an exited program's output (its DESTROY_SOCKET_TIMEOUT_MS). */
const DRAIN_AFTER_EXIT_MS = 200

/**
 * node-pty closes the PTY 200 ms after its program exits, read or not. With the
 * output held back (`pause`) nothing reads it, so whatever the program printed last
 * was thrown away and its exit reported ahead of it. This puts that close off until
 * the output is let go and had the same time to be read; holding it again starts
 * over. node-pty reports the exit once the PTY is closed, so it still comes last.
 */
class PtyHold {
  private held = false
  /** The close node-pty asked for meanwhile. */
  private close: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(socket: PtySocket) {
    const destroy = socket.destroy.bind(socket)
    socket.destroy = (...args) => {
      // The end of the output (EIO) while it drains closes it for good.
      if (!this.held) {
        this.stopTimer()
        this.close = null
        return destroy(...args)
      }
      this.close = () => { if (!socket.destroyed) destroy(...args) }
      return socket
    }
  }

  pause(): void {
    this.held = true
    this.stopTimer()
  }

  resume(): void {
    this.held = false
    if (this.close && !this.timer) this.timer = setTimeout(() => this.release(), DRAIN_AFTER_EXIT_MS)
  }

  /** Nobody wants the rest: a close that was put off happens now, and later ones at once. */
  release(): void {
    this.held = false
    this.stopTimer()
    const close = this.close
    this.close = null
    close?.()
  }

  private stopTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }
}

interface PtySpawnCallbacks {
  onData?: (data: string) => void
  onExit?: (exitCode: number) => void
}

export class PtyManager {
  private instances: Map<string, PtyInstance> = new Map()

  spawn(
    id: string,
    shell: string,
    cwd: string,
    cols: number,
    rows: number,
    args?: string[],
    extraEnv?: Record<string, string>,
    callbacks?: PtySpawnCallbacks,
    condaEnv?: CondaEnvInfo | null
  ): void {
    if (this.instances.has(id)) {
      this.kill(id)
    }
    const proc = pty.spawn(shell, args ?? [], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: { ...getShellEnv({}, { condaEnv }), COLORTERM: 'truecolor', ...extraEnv }
    })
    if (callbacks?.onData) {
      proc.onData(callbacks.onData)
    }
    if (callbacks?.onExit) {
      proc.onExit(({ exitCode }) => callbacks.onExit?.(exitCode))
    }
    const socket = process.platform === 'win32' ? undefined : (proc as unknown as { _socket?: PtySocket })._socket
    this.instances.set(id, { process: proc, projectDir: cwd, hold: socket ? new PtyHold(socket) : null })
  }

  write(id: string, data: string): void {
    this.instances.get(id)?.process.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    try {
      this.instances.get(id)?.process.resize(cols, rows)
    } catch {
      // Process already exited, fd is closed — ignore
    }
  }

  /** Stops reading the PTY: once the kernel buffer fills, the program blocks on its writes. */
  pause(id: string): void {
    try {
      this.instances.get(id)?.hold?.pause()
      this.instances.get(id)?.process.pause()
    } catch {
      // Already exited.
    }
  }

  resume(id: string): void {
    try {
      this.instances.get(id)?.process.resume()
      this.instances.get(id)?.hold?.resume()
    } catch {
      // Already exited.
    }
  }

  onData(id: string, callback: (data: string) => void): void {
    this.instances.get(id)?.process.onData(callback)
  }

  onExit(id: string, callback: (exitCode: number) => void): void {
    this.instances.get(id)?.process.onExit(({ exitCode }) => callback(exitCode))
  }

  /** The root pid of every live PTY, by id (the tab's, for tabs). */
  pids(): Map<string, number> {
    const pids = new Map<string, number>()
    for (const [id, instance] of this.instances) {
      if (instance.process.pid > 0) pids.set(id, instance.process.pid)
    }
    return pids
  }

  kill(id: string): void {
    const instance = this.instances.get(id)
    if (instance) {
      instance.hold?.release()
      instance.process.kill()
      this.instances.delete(id)
    }
  }

  killAll(): void {
    for (const [id] of this.instances) {
      this.kill(id)
    }
  }
}
