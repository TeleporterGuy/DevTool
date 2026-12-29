import { execFile } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { HOOK_TAB_ID_HEADER } from '../shared/hook-protocol'

const DEFAULT_CODEX_HOME = path.join(os.homedir(), '.codex')

export class CodexSessionManager {
  private sharedHome: string
  private sqlite3Missing = false

  constructor(sharedHome = DEFAULT_CODEX_HOME) {
    this.sharedHome = sharedHome
  }

  findStateDbs(): string[] {
    let entries: string[]
    try {
      entries = fs.readdirSync(this.sharedHome)
    } catch {
      return []
    }

    const dbs: { path: string; n: number }[] = []
    for (const name of entries) {
      const m = /^state_(\d+)\.sqlite$/.exec(name)
      if (!m) continue
      dbs.push({ path: path.join(this.sharedHome, name), n: parseInt(m[1], 10) })
    }
    dbs.sort((a, b) => b.n - a.n)
    return dbs.map(d => d.path)
  }

  /** Recover pre-fix phone chats. A cwd can be shared by unrelated tasks,
   * forks and reviewers, so require our original developer note for this tab. */
  async findChatThread(cwd: string, tabId: string): Promise<string | null> {
    const db = this.findStateDbs()[0]
    if (!db) return null
    const sql = `SELECT json_object('id',id,'file',rollout_path) FROM threads
      WHERE cwd = '${cwd.replace(/'/g, "''")}' AND archived = 0 AND source = 'vscode'
      ORDER BY created_at DESC LIMIT 20`
    const rows = await this.queryDb(db, sql)
    if (!rows) return null
    const header = `-H '${HOOK_TAB_ID_HEADER}: ${tabId}'`
    for (const row of rows.split('\n')) {
      try {
        const { id, file } = JSON.parse(row)
        if (typeof id !== 'string' || typeof file !== 'string' || !file.endsWith(`-${id}.jsonl`)) continue
        if (!path.resolve(file).startsWith(path.resolve(this.sharedHome, 'sessions') + path.sep)) continue
        // Only inspect the start of the rollout, never tool results or later turns.
        const handle = await fs.promises.open(file, 'r')
        const buffer = Buffer.alloc(256 * 1024)
        const { bytesRead } = await handle.read(buffer).finally(() => handle.close())
        for (const line of buffer.toString('utf8', 0, bytesRead).split('\n')) {
          const { type, payload } = JSON.parse(line)
          if (type !== 'response_item' || payload?.type !== 'message') continue
          if (payload.role !== 'developer') break
          const text = payload.content?.[0]?.text
          if (typeof text === 'string' && text.startsWith('DevTool context.') && text.includes(header)) return id
        }
      } catch {
        // Missing, truncated or unreadable rollout.
      }
    }
    return null
  }

  async readLatestSessionId(cwd: string, afterTs = 0): Promise<string | null> {
    if (this.sqlite3Missing) return null

    const dbPaths = this.findStateDbs()
    if (dbPaths.length === 0) return null

    const escapedCwd = cwd.replace(/'/g, "''")
    const safeAfterTs = Number.isFinite(afterTs) ? Math.floor(afterTs) : 0
    const sql = `SELECT id FROM threads WHERE cwd = '${escapedCwd}' AND created_at >= ${safeAfterTs} ORDER BY created_at DESC LIMIT 1`

    for (const dbPath of dbPaths) {
      const result = await this.queryDb(dbPath, sql)
      if (result !== undefined) return result
    }
    return null
  }

  /**
   * Query a single state DB. Returns:
   * - string: session ID found
   * - null: query succeeded but no results, or sqlite3 binary missing (ENOENT)
   * - undefined: DB-level error, caller should try next DB
   */
  private queryDb(dbPath: string, sql: string): Promise<string | null | undefined> {
    return new Promise((resolve) => {
      execFile('sqlite3', ['-readonly', dbPath, sql], { encoding: 'utf-8', timeout: 3000 }, (err, stdout) => {
        if (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            this.sqlite3Missing = true
            resolve(null)
            return
          }
          resolve(undefined)
          return
        }
        const id = stdout.trim()
        resolve(id || null)
      })
    })
  }

  buildRemoteReadSessionScript(cwd: string, afterTs = 0): string {
    const safeAfterTs = Number.isFinite(afterTs) ? Math.floor(afterTs) : 0
    const payloadB64 = Buffer.from(JSON.stringify({ cwd, afterTs: safeAfterTs }), 'utf8').toString('base64')
    const script = `
import base64, glob, json, os, re, sqlite3

data = json.loads(base64.b64decode('${payloadB64}').decode())
home = os.path.expanduser('~/.codex')
dbs = glob.glob(os.path.join(home, 'state_*.sqlite'))

def db_num(p):
    m = re.search(r'state_(\\d+)\\.sqlite$', p)
    return int(m.group(1)) if m else -1

dbs.sort(key=db_num, reverse=True)

sessionId = None
for db in dbs:
    try:
        conn = sqlite3.connect('file:' + db + '?mode=ro', uri=True)
        row = conn.execute(
            'SELECT id FROM threads WHERE cwd = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1',
            (data['cwd'], data.get('afterTs', 0))
        ).fetchone()
        conn.close()
        if row:
            sessionId = row[0]
            break
    except Exception:
        continue

print(json.dumps({'sessionId': sessionId}))
`.trim()

    return `python3 -c ${this.shellQuote(script)}`
  }

  private shellQuote(value: string): string {
    return "'" + value.replace(/'/g, "'\\''") + "'"
  }
}
