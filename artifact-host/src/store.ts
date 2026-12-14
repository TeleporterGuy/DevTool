import { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'

export const digest = (secret: string): string => createHash('sha256').update(secret).digest('hex')
const secret = (): string => randomBytes(32).toString('base64url')
const DAY = 86_400_000

export interface Limits {
  bytes: number
  shares: number
  days: number
  comments: number
}

export const defaults: Limits = { bytes: 500 * 1024 * 1024, shares: 50, days: 30, comments: 1000 }

/** No link secrets, plaintext, publisher credentials or invitation codes persist here. */
export class Store {
  readonly db: DatabaseSync
  readonly limits: Limits
  constructor(path: string, limits = defaults) {
    this.db = new DatabaseSync(path)
    this.limits = limits
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS publishers (id TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS shares (
        id TEXT PRIMARY KEY, publisher TEXT NOT NULL REFERENCES publishers ON DELETE CASCADE,
        mode TEXT NOT NULL, expires INTEGER NOT NULL, writeHash TEXT, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS shares_owner ON shares(publisher);
      CREATE INDEX IF NOT EXISTS shares_expiry ON shares(expires);
      CREATE TABLE IF NOT EXISTS replies (
        share TEXT NOT NULL REFERENCES shares ON DELETE CASCADE,
        created INTEGER NOT NULL, data BLOB NOT NULL, UNIQUE(share, data)
      );
    `)
  }

  clean(): void {
    this.db.prepare('DELETE FROM invites WHERE expires <= ?').run(Date.now())
    this.db.prepare('DELETE FROM shares WHERE expires <= ?').run(Date.now())
  }

  invite(): string {
    const code = secret()
    this.db.prepare('INSERT INTO invites VALUES (?, ?)').run(digest(code), Date.now() + DAY)
    return code
  }

  redeem(code: string): string | undefined {
    const token = secret()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!this.db.prepare('DELETE FROM invites WHERE hash = ? AND expires > ?').run(digest(code), Date.now()).changes) return
      this.db.prepare('INSERT INTO publishers VALUES (?, ?)').run(randomBytes(12).toString('hex'), digest(token))
      this.db.exec('COMMIT')
      return token
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
    }
  }

  owner(token: string): string | undefined {
    return this.db.prepare('SELECT id FROM publishers WHERE hash = ?').get(digest(token))?.id as string | undefined
  }

  publish(id: string, owner: string, mode: string, writeHash: string | null, data: Uint8Array): number | undefined {
    this.clean()
    const expires = Date.now() + this.limits.days * DAY
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO shares
      SELECT ?, ?, ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM shares WHERE publisher = ?) < ?
        AND (SELECT TOTAL(length(data)) FROM shares WHERE publisher = ?)
          + (SELECT TOTAL(length(r.data)) FROM replies r JOIN shares s ON r.share=s.id WHERE s.publisher = ?) + ? <= ?
    `).run(id, owner, mode, expires, writeHash, data, owner, this.limits.shares, owner, owner, data.length, this.limits.bytes)
    return result.changes ? expires : undefined
  }

  reply(id: string, writeHash: string, data: Uint8Array): boolean {
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO replies
      SELECT id, ?, ? FROM shares s
      WHERE s.id = ? AND writeHash = ? AND expires > ?
        AND (SELECT COUNT(*) FROM replies WHERE share = s.id) < ?
        AND (SELECT TOTAL(length(data)) FROM shares WHERE publisher = s.publisher)
          + (SELECT TOTAL(length(r.data)) FROM replies r JOIN shares t ON r.share=t.id WHERE t.publisher = s.publisher)
          + ? <= ?
    `).run(Date.now(), data, id, writeHash, Date.now(), this.limits.comments, data.length, this.limits.bytes)
    return !!result.changes
  }
}
