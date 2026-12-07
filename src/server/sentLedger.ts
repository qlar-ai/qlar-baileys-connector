import * as crypto from 'crypto'
import * as fs from 'fs'
import * as path from 'path'
import { atomicWriteFileSync, SENT_DIR, SessionStateCipher, StateLog } from './sessionState'

/*
  The messages Messenger-BE pushed to a session for WhatsApp, by Messenger-BE's id for them: the ones being sent
  and the ones WhatsApp has taken. Both outlive the process.

  - Sent: a message pushed again is not sent again, also after a restart. Messenger-BE pushes a message again
    when it cannot tell whether its first push arrived; it does so for at most 45 s (ConnectorOutbox.Bound), and
    the connector may restart in that time (a deployment, a crash, a node drain).
  - Being sent: Messenger-BE counts a message as delivered once its push arrives here. One the process could not
    hand to WhatsApp before it stopped (WhatsApp was reconnecting, or the push came in while stopping) is sent by
    the next run, instead of being lost without anybody being told.

  One small file per message under `<sessionDir>/sent/`, sealed like the rest of the state. Its name is the time the
  push arrived and a hash of the id: the id comes from the server and never names a file. Written before the message
  goes to WhatsApp, and again once WhatsApp has it; a process that dies between WhatsApp taking it and that second
  write can still send that one message twice.
  Disposable: a record that does not open never keeps a session from starting, and goes once it is too old.

  No Baileys import here, so it can be tested under tsx.
*/

/** Far longer than Messenger-BE pushes a message again, and the same as it remembers inbound ids. */
export const SENT_MAX_AGE_MS = 24 * 60 * 60_000
export const SENT_MAX_ITEMS = 500

/** What is needed to send a message again in another process. */
export type PendingPush =
  | { kind: 'text'; to: string; text: string; quotedMessageId?: string }
  | { kind: 'image'; to: string; imageUrl: string; caption?: string }

export interface PendingSend {
  clientMessageId: string
  push: PendingPush
  /** When the push arrived. */
  at: number
}

interface SentEntry {
  state: 'pending' | 'sent'
  /** What WhatsApp called it once sent; empty for a voice note. */
  waMessageId: string
  push?: PendingPush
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
        const stored = JSON.parse(text) as { id?: unknown; state?: unknown; waMessageId?: unknown; push?: unknown; at?: unknown }
        if (typeof stored.id !== 'string' || typeof stored.at !== 'number') throw new Error('not a sent message record')
        // Only the file named after it counts: one copied or renamed into place is not trusted.
        if (fileFor(stored.id, stored.at) !== name) throw new Error('record does not match its file name')
        const entry: SentEntry = { state: 'sent', waMessageId: '', at: stored.at, file: name }
        if (stored.state === 'pending') {
          if (!isPendingPush(stored.push)) throw new Error('pending record without a message')
          entry.state = 'pending'
          entry.push = stored.push
        } else {
          entry.waMessageId = typeof stored.waMessageId === 'string' ? stored.waMessageId : ''
        }
        loaded.push([stored.id, entry])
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

  /** WhatsApp's id for a message already sent, or undefined when it was not (or is still being sent). */
  get(clientMessageId: string): string | undefined {
    const entry = this.entries.get(clientMessageId)
    if (!entry || entry.state !== 'sent') return undefined
    if (this.now() - entry.at > this.maxAgeMs) {
      this.remove(clientMessageId, entry)
      return undefined
    }
    return entry.waMessageId
  }

  /** Messages an earlier run did not get to WhatsApp, oldest first. */
  pending(): PendingSend[] {
    return [...this.entries]
      .filter(([, entry]) => entry.state === 'pending')
      .map(([clientMessageId, entry]) => ({ clientMessageId, push: entry.push!, at: entry.at }))
  }

  /** Remembers a message about to go to WhatsApp, so the next run sends it should this one not. */
  begin(clientMessageId: string, push: PendingPush): void {
    if (this.entries.has(clientMessageId)) return
    const entry: SentEntry = { state: 'pending', waMessageId: '', push, at: this.now() }
    this.entries.set(clientMessageId, entry)
    this.write(clientMessageId, entry)
    this.prune()
  }

  /** Remembers a message WhatsApp has taken. A disk that refuses it costs the restart, not the memory. */
  record(clientMessageId: string, waMessageId: string): void {
    const existing = this.entries.get(clientMessageId)
    if (existing?.state === 'sent') return
    const entry: SentEntry = existing ?? { state: 'sent', waMessageId, at: this.now() }
    entry.state = 'sent'
    entry.waMessageId = waMessageId
    entry.push = undefined
    if (!existing) this.entries.set(clientMessageId, entry)
    this.write(clientMessageId, entry)
    this.prune()
  }

  /** Forgets a message that did not reach WhatsApp: Messenger-BE was told, and may push it again. */
  forget(clientMessageId: string): void {
    const entry = this.entries.get(clientMessageId)
    if (entry) this.remove(clientMessageId, entry)
  }

  private write(clientMessageId: string, entry: SentEntry): void {
    const name = fileFor(clientMessageId, entry.at)
    try {
      if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir) // not recursive: the session's directory must exist
      const stored = entry.state === 'pending'
        ? { id: clientMessageId, state: 'pending', push: entry.push, at: entry.at }
        : { id: clientMessageId, state: 'sent', waMessageId: entry.waMessageId, at: entry.at }
      atomicWriteFileSync(path.join(this.dir, name), this.cipher().encodeFile(`${SENT_DIR}/${name}`, JSON.stringify(stored)))
      entry.file = name
    } catch (err) {
      this.opts.log.error({ err: (err as Error).message, state: entry.state }, '[sent] could not store a message record - remembered until the process ends only')
    }
  }

  /** Oldest first; one still being sent is kept until it is too old. */
  private prune(): void {
    const cutoff = this.now() - this.maxAgeMs
    let over = this.entries.size - this.maxItems
    for (const [id, entry] of this.entries) {
      const expired = entry.at < cutoff
      if (over <= 0 && !expired) break
      if (!expired && entry.state === 'pending') continue
      this.remove(id, entry)
      over--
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

function isPendingPush(value: unknown): value is PendingPush {
  const push = value as Partial<Record<string, unknown>> | null
  if (!push || typeof push.to !== 'string') return false
  if (push.kind === 'text') return typeof push.text === 'string'
  if (push.kind === 'image') return typeof push.imageUrl === 'string'
  return false
}

function fileFor(clientMessageId: string, at: number): string {
  const hash = crypto.createHash('sha256').update(clientMessageId, 'utf-8').digest('hex').slice(0, 32)
  return `${String(at).padStart(15, '0')}-${hash}.json`
}
