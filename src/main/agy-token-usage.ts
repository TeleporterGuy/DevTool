import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Read live WALs through SQLite. A closed WAL database in a read-only
 * directory can lack the sidecars SQLite needs to take locks. */
function query<T>(file: string, read: (db: DatabaseSync) => T): T {
  let db = new DatabaseSync(file, { readOnly: true })
  try {
    try {
      db.prepare('PRAGMA schema_version').get()
    } catch (error) {
      // SQLITE_CANTOPEN while acquiring a read lock. Never bypass a live WAL.
      if ((error as { errcode?: number }).errcode !== 14 || fs.existsSync(file + '-wal')) throw error
      db.close()
      db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true })
    }
    return read(db)
  } finally {
    if (db.isOpen) db.close()
  }
}

/** The first workspace is the launch folder. Additional directories must
 * not cause one conversation to count towards multiple projects. */
export function agySessions(root: string): Array<[string, string]> {
  return query(path.join(root, 'conversation_summaries.db'), db => {
    const sessions: Array<[string, string]> = []
    for (const row of db.prepare('SELECT conversation_id, workspace_uris FROM conversation_summaries').iterate()) {
      const id = row.conversation_id
      if (typeof id !== 'string' || !/^[\w-]+$/.test(id) || typeof row.workspace_uris !== 'string') continue
      try {
        const uris = JSON.parse(row.workspace_uris)
        if (Array.isArray(uris) && typeof uris[0] === 'string') {
          sessions.push([path.join(root, 'conversations', id + '.db'), fileURLToPath(uris[0])])
        }
      } catch {
        // No local workspace for this conversation.
      }
    }
    return sessions
  })
}

// agy stores protobuf metadata. Walk just the requested fields without
// decoding prompt payloads or allocating copies of length-delimited fields.
function varint(data: Uint8Array, start: number): [number, number] {
  let value = 0
  for (let i = start; i < data.length && i < start + 10; i++) {
    value += (data[i] & 127) * 2 ** (7 * (i - start))
    if (data[i] < 128) return [value, i + 1]
  }
  throw new Error('Invalid agy varint')
}

function fields(data: Uint8Array): Map<number, number | Uint8Array> {
  const values = new Map<number, number | Uint8Array>()
  for (let pos = 0; pos < data.length;) {
    const [tag, start] = varint(data, pos)
    const field = tag >>> 3
    switch (tag & 7) {
      case 0: {
        const [value, end] = varint(data, start)
        values.set(field, value)
        pos = end
        break
      }
      case 2: {
        const [length, offset] = varint(data, start)
        pos = offset + length
        values.set(field, data.subarray(offset, pos))
        break
      }
      case 1: pos = start + 8; break
      case 5: pos = start + 4; break
      default: throw new Error('Invalid agy wire type')
    }
    if (!field || pos > data.length) throw new Error('Invalid agy metadata')
  }
  return values
}

function bytes(value: unknown): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array()
}

/** One gen_metadata record per model call. The same usage is repeated
 * in attempt details and step metadata, so only read the generation total. */
export function readAgy(file: string, add: (timestamp: number, model: string, counts: number[]) => void): void {
  query(file, db => {
    const step = db.prepare('SELECT metadata FROM steps WHERE idx = ?')
    for (const row of db.prepare('SELECT data FROM gen_metadata').iterate()) {
      const generation = fields(bytes(row.data))
      const info = fields(bytes(generation.get(1)))
      const usage = fields(bytes(info.get(4)))
      const indices = bytes(generation.get(2))
      if (!usage.size || !indices.length) continue
      // Packed step indices, then the first step's created_at.seconds.
      const [first] = varint(indices, 0)
      const metadata = fields(bytes(step.get(first)?.metadata))
      const seconds = fields(bytes(metadata.get(1))).get(1)
      if (typeof seconds !== 'number') continue
      const model = Buffer.from(bytes(info.get(19))).toString() || Buffer.from(bytes(info.get(21))).toString() || 'unknown'
      const counts = [2, 3, 5, 4].map(field => {
        const value = usage.get(field)
        return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0
      })
      add(seconds * 1000, model, counts)
    }
  })
}
