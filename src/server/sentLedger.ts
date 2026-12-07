import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { atomicWriteFileSync, SENT_DIR, SessionStateCipher, StateLog } from './sessionState'

/*
  The messages of a session that WhatsApp has already taken, by Messenger-BE's id for them, so a message pushed
  again is not sent again, also after a restart. Messenger-BE pushes a message again when it cannot tell whether
  its first push arrived; it does so for at most 45 s (ConnectorOutbox.Bound), and the connector may restart in
  that time (a deployment, a crash, a node drain).

  One small file per message under `<sessionDir>/sent/`, sealed like the rest of the state. Its name is the time
  and a hash of the id: the id comes from the server and never names a file. Written once WhatsApp has the message,
  before anything is reported back; a process that dies in between can still send that one message twice.
  Disposable: a record that does not open never keeps a session from starting, and goes once it is too old.

  No Baileys import here, so it can be tested under tsx.
*/

/** Far longer than Messenger-BE pushes a message again, and the same as it remembers inbound ids. */
export const SENT_MAX_AGE_MS = 24 * 60 * 60_000
export const SENT_MAX_ITEMS = 500

interface SentEntry {
  /** What WhatsApp called it; empty for a voice note. */
  waMessageId: string
  at: number
  /** File name once persisted. */
  file?: string
}

export interface SentLedgerOptions {
  /** The session's directory; never created here, so a wiped session stays wiped. */
  sessionDir: string
  log: StateLog
  cipher?: () => SessionStateCipher
  maxItems?: number
  maxAgeMs?: number
  now?: () => number
}

export class SentLedger {
  /** Oldest first. */
  private readonly entries = new Map<string, SentEntry>()
  private cipherCache: SessionStateCipher | undefined
  private readonly dir: string
  private readonly maxItems: number
  private readonly maxAgeMs: number
  private readonly now: () => number

  constructor(private readonly opts: SentLedgerOptions) {
    this.dir = path.join(opts.sessionDir, SENT_DIR)
    this.maxItems = opts.maxItems ?? SENT_MAX_ITEMS
    this.maxAgeMs = opts.maxAgeMs ?? SENT_MAX_AGE_MS
    this.now = opts.now ?? Date.now
  }

  get size(): number {
    return this.entries.size
  }

  /** Takes over what earlier runs recorded. Synchronous, so it is complete before the first push is handled. */
  load(): void {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json')).sort()
    } catch {
      return
    }
    const loaded: [string, SentEntry][] = []
    for (const name of names) {
      // Expired by its name alone, so a record that no longer opens (its key gone after a downgrade) does not stay.
      const at = Number(name.slice(0, 15))
      if (Number.isFinite(at) && this.now() - at > this.maxAgeMs) {
        fs.rmSync(path.join(this.dir, name), { force: true })
        continue
      }
      try {
        const text = this.cipher().decodeFile(`${SENT_DIR}/${name}`, fs.readFileSync(path.join(this.dir, name), 'utf-8'))
        const stored = JSON.parse(text) as { id?: unknown; waMessageId?: unknown; at?: unknown }
        if (typeof stored.id !== 'string' || typeof stored.at !== 'number') throw new Error('not a sent message record')
        // Only the file named after it counts: one copied or renamed into place is not trusted.
        if (fileFor(stored.id, stored.at) !== name) throw new Error('record does not match its file name')
        loaded.push([stored.id, { waMessageId: typeof stored.waMessageId === 'string' ? stored.waMessageId : '', at: stored.at, file: name }])
      } catch (err) {
        // Left as it is, like every state file that does not open.
        this.opts.log.error({ err: (err as Error).message, file: name }, '[sent] record does not open - left untouched')
      }
    }
    for (const [id, entry] of loaded) {
      if (!this.entries.has(id)) this.entries.set(id, entry)
    }
    this.prune()
    if (loaded.length > 0) this.opts.log.info({ count: this.entries.size }, '[sent] message ids of earlier runs remembered')
  }

  /** WhatsApp's id for a message already sent, or undefined when it was not. */
  get(clientMessageId: string): string | undefined {
    const entry = this.entries.get(clientMessageId)
    if (!entry) return undefined
    if (this.now() - entry.at > this.maxAgeMs) {
      this.remove(clientMessageId, entry)
      return undefined
    }
    return entry.waMessageId
  }

  /** Remembers a message WhatsApp has taken. A disk that refuses it costs the restart, not the memory. */
  record(clientMessageId: string, waMessageId: string): void {
    if (this.entries.has(clientMessageId)) return
    const at = this.now()
    const entry: SentEntry = { waMessageId, at }
    this.entries.set(clientMessageId, entry)
    const name = fileFor(clientMessageId, at)
    try {
      if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir) // not recursive: the session's directory must exist
      const text = JSON.stringify({ id: clientMessageId, waMessageId, at })
      atomicWriteFileSync(path.join(this.dir, name), this.cipher().encodeFile(`${SENT_DIR}/${name}`, text))
      entry.file = name
    } catch (err) {
      this.opts.log.error({ err: (err as Error).message }, '[sent] could not store a sent message id - remembered until the process ends only')
    }
    this.prune()
  }

  private prune(): void {
    const cutoff = this.now() - this.maxAgeMs
    for (const [id, entry] of this.entries) {
      if (this.entries.size <= this.maxItems && entry.at >= cutoff) break
      this.remove(id, entry)
    }
  }

  private remove(id: string, entry: SentEntry): void {
    this.entries.delete(id)
    if (!entry.file) return
    try {
      fs.rmSync(path.join(this.dir, entry.file), { force: true })
    } catch (err) {
      this.opts.log.warn({ err: (err as Error).message, file: entry.file }, '[sent] old record could not be removed from disk')
    }
  }

  private cipher(): SessionStateCipher {
    if (!this.cipherCache) this.cipherCache = this.opts.cipher?.() ?? SessionStateCipher.forSession(this.opts.sessionDir)
    return this.cipherCache
  }
}

function fileFor(clientMessageId: string, at: number): string {
  const hash = crypto.createHash('sha256').update(clientMessageId, 'utf-8').digest('hex').slice(0, 32)
  return `${String(at).padStart(15, '0')}-${hash}.json`
}
