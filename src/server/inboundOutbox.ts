import * as fs from 'fs'
import * as path from 'path'
import type { HubGate } from './hubGate'
import { atomicWriteFileSync, OUTBOX_DIR, SessionStateCipher, StateLog } from './sessionState'

/*
  What WhatsApp delivered and Messenger-BE has not taken yet, in order. WhatsApp never delivers a message
  twice, so one that cannot be handed over (a Messenger-BE restart longer than the hub gate's wait) must be
  kept: in memory, and on disk under `<sessionDir>/outbox/` as soon as it has to wait, sealed like the rest
  of the state. Messenger-BE recognises a repeated MessageInbound by its WhatsApp id, so sending one again
  after a lost reply is safe. A message is never dropped because Messenger-BE refuses it (its database or Redis
  may be away for an hour), only for its age; one that is refused again and again no longer holds up the ones
  behind it. A reaction has no such id: it is kept only until it has been sent once. So is a group join, for a
  second reason: a hub that predates GroupMembersJoined refuses it every time, and it must never wedge the queue.

  No Baileys import here, so it can be tested under tsx.
*/

export type OutboxMethod = 'MessageInbound' | 'ReactionInbound' | 'GroupMembersJoined'

const OUTBOX_METHODS: readonly OutboxMethod[] = ['MessageInbound', 'ReactionInbound', 'GroupMembersJoined']

/** Methods sent once and dropped on failure: no id to recognise a repeat by, or a hub that may not know them. */
const SENT_ONCE: readonly OutboxMethod[] = ['ReactionInbound', 'GroupMembersJoined']

interface OutboxItem {
  method: OutboxMethod
  payload: unknown
  at: number
  /** File name once persisted. */
  file?: string
  /** Times Messenger-BE answered with an error. */
  refused: number
  /** Once it no longer holds up the others: not tried between them before this. */
  notBefore: number
}

export interface InboundOutboxOptions {
  /** The session's directory; never created here, so a wiped session stays wiped. */
  sessionDir: string
  gate: HubGate
  /** Hands one item over; rejects when that failed. */
  deliver: (method: OutboxMethod, payload: unknown) => Promise<unknown>
  /** Whether the hub connection is still up: an error while it is came from Messenger-BE itself. */
  isConnected: () => boolean
  log: StateLog
  cipher?: () => SessionStateCipher
  maxItems?: number
  maxAgeMs?: number
  retryDelaysMs?: number[]
  now?: () => number
}

/** Older than this, an answer would come out of nowhere. Messenger-BE remembers message ids as long. */
export const OUTBOX_MAX_AGE_MS = 24 * 60 * 60_000
export const OUTBOX_MAX_ITEMS = 500
/**
 * Pause after a refusal; the last one repeats. While the first of them run, the messages behind wait, so a
 * short fault never changes the order.
 */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000]
/** Messages behind a refused one that are refused as well: then it is not that one message, and the rest waits. */
const MAX_REFUSED_PROBES = 3
/** How long one wait for the hub lasts before the loop looks at the queue again. */
const GATE_WAIT_MS = 60_000

let fileCounter = 0

export class InboundOutbox {
  private items: OutboxItem[] = []
  private draining = false
  /** The one being sent right now. */
  private sending: OutboxItem | null = null
  private stopped = false
  private wake: (() => void) | null = null
  private cipherCache: SessionStateCipher | undefined
  private readonly dir: string
  private readonly maxItems: number
  private readonly maxAgeMs: number
  private readonly delays: number[]
  private readonly now: () => number

  constructor(private readonly opts: InboundOutboxOptions) {
    this.dir = path.join(opts.sessionDir, OUTBOX_DIR)
    this.maxItems = opts.maxItems ?? OUTBOX_MAX_ITEMS
    this.maxAgeMs = opts.maxAgeMs ?? OUTBOX_MAX_AGE_MS
    this.delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS
    this.now = opts.now ?? Date.now
  }

  get size(): number {
    return this.items.length
  }

  /** Takes over what an earlier run left on disk, ahead of anything new, and starts delivering it. */
  load(): void {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.json')).sort()
    } catch {
      return
    }
    const known = new Set(this.items.map((item) => item.file))
    const stored: OutboxItem[] = []
    for (const name of names) {
      if (known.has(name)) continue
      try {
        const text = this.cipher().decodeFile(`${OUTBOX_DIR}/${name}`, fs.readFileSync(path.join(this.dir, name), 'utf-8'))
        const item = JSON.parse(text) as OutboxItem
        if (!OUTBOX_METHODS.includes(item.method)) continue
        stored.push({ method: item.method, payload: item.payload, at: item.at, file: name, refused: 0, notBefore: 0 })
      } catch (err) {
        // Left as it is, like every state file that does not open.
        this.opts.log.error({ err: (err as Error).message, file: name }, '[outbox] stored message does not open - left untouched')
      }
    }
    if (stored.length === 0) return
    this.opts.log.info({ count: stored.length }, '[outbox] messages of an earlier run to deliver')
    this.items = [...stored, ...this.items]
    this.trim()
    void this.drain()
  }

  /**
   * Queues one item and delivers it. With the hub up and nothing waiting it is sent in this very tick and
   * never touches the disk.
   */
  add(method: OutboxMethod, payload: unknown): void {
    const item: OutboxItem = { method, payload, at: this.now(), refused: 0, notBefore: 0 }
    this.items.push(item)
    if (this.stopped || !this.opts.gate.isOpen || this.items.length > 1) this.persist(item)
    this.trim()
    // Behind one that keeps being refused: no reason to wait for its next turn.
    if (this.items[0].refused > this.delays.length) this.wake?.()
    void this.drain()
  }

  /** Waits until everything is delivered, at most `timeoutMs`; gives up at once when the hub is away. */
  async flush(timeoutMs: number): Promise<void> {
    const deadline = this.now() + timeoutMs
    while (this.items.length > 0 && this.opts.gate.isOpen && this.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  /** Stops delivering; what is still waiting is on disk for the next run. */
  stop(): void {
    this.stopped = true
    for (const item of this.items) this.persist(item)
    this.wake?.()
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (!this.stopped && this.items.length > 0) {
        this.dropExpired()
        const head = this.items[0]
        if (!head) break
        if (!this.opts.gate.isOpen) {
          this.persist(head)
          await this.opts.gate.wait(GATE_WAIT_MS)
          continue
        }
        // Always the oldest first, so a fault that ends leaves the order as it was.
        if (await this.send(head)) continue
        if (head.refused > this.delays.length && (await this.sendPast(head))) continue
        if (this.items.includes(head)) await this.sleep(this.delayOf(head))
      }
    } finally {
      this.draining = false
    }
  }

  /** Tries what waits behind a message that keeps being refused. True when something went out. */
  private async sendPast(head: OutboxItem): Promise<boolean> {
    let refused = 0
    for (const item of this.items.filter((other) => other !== head && other.notBefore <= this.now())) {
      if (this.stopped || !this.opts.gate.isOpen || !this.opts.isConnected() || refused >= MAX_REFUSED_PROBES) return false
      if (await this.send(item)) return true
      refused++
      item.notBefore = this.now() + this.delayOf(item)
    }
    return false
  }

  /** True when the item is dealt with; false when it stays. */
  private async send(item: OutboxItem): Promise<boolean> {
    this.sending = item
    try {
      await this.opts.deliver(item.method, item.payload)
      this.remove(item)
      return true
    } catch (err) {
      if (SENT_ONCE.includes(item.method)) {
        // Messenger-BE may have taken it: without an id to recognise it by, it is not sent twice. A join
        // may also meet a hub that has no such method, which would refuse it forever.
        this.opts.log.error({ err }, `[hub] ${item.method} failed`)
        this.remove(item)
        return true
      }
      if (this.opts.isConnected()) item.refused++
      for (const waiting of this.items) this.persist(waiting)
      this.opts.log.warn({ err, waiting: this.items.length, refused: item.refused }, '[hub] MessageInbound failed - kept, retrying')
      return false
    } finally {
      this.sending = null
    }
  }

  private delayOf(item: OutboxItem): number {
    return this.delays[Math.min(Math.max(item.refused, 1), this.delays.length) - 1] ?? 1_000
  }

  private dropExpired(): void {
    for (const item of this.items.filter((other) => this.now() - other.at > this.maxAgeMs)) {
      this.opts.log.error({ method: item.method, at: new Date(item.at).toISOString(), refused: item.refused }, '[outbox] message too old to deliver - dropped')
      this.remove(item)
    }
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopped) return Promise.resolve()
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.wake = null
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.wake = done
    })
  }

  /** Bounded: the oldest goes first, never the one being sent right now. */
  private trim(): void {
    while (this.items.length > this.maxItems) {
      const dropped = this.items.find((item) => item !== this.sending)!
      this.opts.log.error({ maxItems: this.maxItems, at: new Date(dropped.at).toISOString() }, '[outbox] full - oldest message dropped')
      this.remove(dropped)
    }
  }

  private cipher(): SessionStateCipher {
    if (!this.cipherCache) this.cipherCache = this.opts.cipher?.() ?? SessionStateCipher.forSession(this.opts.sessionDir)
    return this.cipherCache
  }

  private persist(item: OutboxItem): void {
    if (item.file) return
    fileCounter = (fileCounter + 1) % 1_000_000
    const name = `${String(item.at).padStart(15, '0')}-${String(fileCounter).padStart(6, '0')}.json`
    try {
      if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir) // not recursive: the session's directory must exist
      const text = JSON.stringify({ method: item.method, payload: item.payload, at: item.at })
      atomicWriteFileSync(path.join(this.dir, name), this.cipher().encodeFile(`${OUTBOX_DIR}/${name}`, text))
      item.file = name
    } catch (err) {
      this.opts.log.error({ err: (err as Error).message }, '[outbox] could not store a waiting message - kept in memory only')
    }
  }

  private remove(item: OutboxItem): void {
    const index = this.items.indexOf(item)
    if (index >= 0) this.items.splice(index, 1)
    if (!item.file) return
    try {
      fs.rmSync(path.join(this.dir, item.file), { force: true })
    } catch (err) {
      this.opts.log.warn({ err: (err as Error).message, file: item.file }, '[outbox] delivered message could not be removed from disk')
    }
  }
}
