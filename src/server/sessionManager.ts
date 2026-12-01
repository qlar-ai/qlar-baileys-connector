import * as fs from 'fs'
import * as path from 'path'
import pino, { Logger } from 'pino'
import { ConnectorSession, SessionMeta } from './connectorSession'
import { isLinked } from './waSession'
import { resolveSessionDir } from './guards'
import { LOCK_FILE } from './dataDirLock'
import { authWritesSettled } from './encryptedAuthState'
import { prepareSessionState, readMeta, StoredMeta, writeMeta } from './sessionState'
import { getProcessKeyring, StateKeyring } from './stateCrypto'
import type { ControlManager } from './controlServer'

/**
 * Holds every live tenant session in this process, keyed by sessionId. This is
 * the multi-session core of the Public hosting server: `startFromCode` spins up
 * a new tenant, `restore` brings persisted ones back after a restart, and each
 * tenant's `{ sessionId, agentId, hubUrl, connectorToken? }` is persisted to
 * `<dataRoot>/<sessionId>/meta.json` so restarts don't need a QR rescan.
 * `connectorToken` / `pendingConnectorToken` are absent in meta.json files written before tokens existed,
 * and encrypted at rest when a state key is configured (see sessionState / stateCrypto).
 */
export class SessionManager implements ControlManager {
  private readonly sessions = new Map<string, ConnectorSession>()
  // Stored sessions being brought up right now.
  private readonly restoring = new Map<string, Promise<void>>()
  private restored = false
  private shuttingDown = false
  private readonly log: Logger = pino({ level: process.env.LOG_LEVEL ?? 'info' })

  /**
   * `hosted` is true for the multi-tenant server and false for the connector a customer runs on
   * their own machine: only hosted sessions declare themselves to the hub (idle sweep, "public
   * server" label).
   */
  constructor(
    private readonly hubUrl: string,
    private readonly dataRoot: string,
    private readonly hosted: boolean = true,
    /** How state is kept at rest; read from the environment unless given (tests). */
    private readonly keyring: StateKeyring = getProcessKeyring(),
  ) {
    fs.mkdirSync(this.dataRoot, { recursive: true })
  }

  /** Start a brand-new tenant session from a one-time pairing code. */
  async startFromCode(code: string): Promise<void> {
    const session = new ConnectorSession(
      this.hubUrl,
      this.dataRoot,
      { code, hosted: this.hosted },
      {
        onRegistered: (meta) => this.register(meta, session),
        onClosed: (sessionId) => this.remove(sessionId),
        onToken: (sessionId, token) => this.persistToken(sessionId, token),
        onPendingToken: (sessionId, token) => this.persistPendingToken(sessionId, token),
      },
    )

    try {
      await session.start()
    } catch (err) {
      await session.stop().catch(() => { /* ignore */ })
      throw err
    }
  }

  private register(meta: SessionMeta, session: ConnectorSession): void {
    const dir = resolveSessionDir(this.dataRoot, meta?.sessionId ?? '')
    if (!dir) {
      // Thrown back into pair(), so the pairing fails instead of writing outside the data root.
      throw new Error('Refusing to register an unsafe session id')
    }
    // Token fields are sealed when a state key is configured; undefined fields drop out as before.
    writeMeta(dir, JSON.parse(JSON.stringify(meta)) as StoredMeta, this.keyring)

    const existing = this.sessions.get(meta.sessionId)
    if (existing && existing !== session) {
      existing.stop().catch(() => { /* ignore */ })
    }
    this.sessions.set(meta.sessionId, session)
    this.log.info({ sessionId: meta.sessionId, total: this.sessions.size }, '[manager] session registered')
  }

  /**
   * Merge a token the hub confirmed into meta.json as `connectorToken` (promoted), dropping any
   * pending one, so the next restart presents the same token.
   */
  private persistToken(sessionId: string, token: string): void {
    this.updateMeta(sessionId, 'connector token persisted', (meta) => {
      const rest: SessionMeta = { ...meta }
      delete rest.pendingConnectorToken
      return { ...rest, connectorToken: token }
    })
  }

  /**
   * Remember a self-generated token before it is first presented, so a lost reply or a restart
   * re-presents the same one. Never used by {@link tokenFor}.
   */
  private persistPendingToken(sessionId: string, token: string): void {
    this.updateMeta(sessionId, 'pending connector token persisted', (meta) => ({ ...meta, pendingConnectorToken: token }))
  }

  /** Read-modify-write of a session's meta.json. Failure is logged (never the token), not thrown. */
  private updateMeta(sessionId: string, what: string, change: (meta: SessionMeta) => SessionMeta): void {
    const dir = resolveSessionDir(this.dataRoot, sessionId)
    if (!dir) {
      this.log.warn({ sessionId }, '[manager] refusing to update meta.json: session id does not resolve inside the data root')
      return
    }
    try {
      const meta = readMeta(dir, this.keyring) as SessionMeta
      writeMeta(dir, change(meta) as StoredMeta, this.keyring)
      this.log.info({ sessionId, what }, '[manager] meta.json updated')
    } catch (err) {
      this.log.error({ err, sessionId, what }, '[manager] meta.json update failed')
    }
  }

  isLive(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Whether every stored session has been brought back (or found to be unusable). */
  isRestored(): boolean {
    return this.restored
  }

  /** Whether the session is stored here, live or not. */
  isStored(sessionId: string): boolean {
    const dir = resolveSessionDir(this.dataRoot, sessionId)
    return dir !== null && fs.existsSync(path.join(dir, 'meta.json'))
  }

  /**
   * Brings a stored session up ahead of its turn when `restore` has not reached it yet. Resolves true once
   * it is live; false when it is not after `timeoutMs` (it could not be restored, or the hub is slow).
   */
  async waitUntilLive(sessionId: string, timeoutMs: number): Promise<boolean> {
    if (!this.restored && !this.sessions.has(sessionId) && this.isStored(sessionId)) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        this.restoreOne(sessionId),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
      ])
      clearTimeout(timer)
    }
    return this.sessions.has(sessionId)
  }

  /** The live session's connector token, or undefined when the session is not live or has none yet. */
  tokenFor(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.getConnectorToken()
  }

  /**
   * Explicitly tear down a session (DELETE /sessions/:id), revoke its WhatsApp link, and
   * wipe its state.
   *
   * `revoke()` rather than `stop()` because this endpoint means "this tenant is finished",
   * not "pause it": closing the socket without logging out leaves a linked device stranded
   * on the customer's phone, holding one of their four slots against a session that no
   * longer exists anywhere.
   *
   * False when the session is only on its way up and WhatsApp could not be told: nothing was torn down.
   */
  async stop(sessionId: string): Promise<boolean> {
    const session = this.sessions.get(sessionId)
    if (session) {
      if (!(await session.revoke())) {
        this.log.warn({ sessionId }, '[manager] session not revoked: its WhatsApp connection is not up yet')
        return false
      }
      this.sessions.delete(sessionId)
    }
    this.wipe(sessionId)
    this.log.info({ sessionId, total: this.sessions.size }, '[manager] session stopped and revoked')
    return true
  }

  /**
   * The process is stopping: every session closes its sockets and keeps its state. Nothing is logged out of
   * WhatsApp and nothing is wiped.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true
    await Promise.all([...this.sessions.values()].map((session) =>
      session.shutdown().catch((err) => this.log.warn({ err }, '[manager] session did not stop cleanly'))))
    await authWritesSettled()
    this.log.info({ total: this.sessions.size }, '[manager] sessions stopped, WhatsApp links kept')
  }

  /** Logout or abandoned pairing — session already tore itself down, just clean up. */
  private remove(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.wipe(sessionId)
    this.log.info({ sessionId, total: this.sessions.size }, '[manager] session removed')
  }

  private wipe(sessionId: string): void {
    const dir = resolveSessionDir(this.dataRoot, sessionId)
    if (!dir) {
      this.log.warn({ sessionId }, '[manager] refusing to wipe: session id does not resolve inside the data root')
      return
    }
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
  }

  /** Bring back sessions persisted on disk after a process/container restart. */
  async restore(): Promise<void> {
    try {
      await this.restoreAll()
    } finally {
      this.restored = true
    }
  }

  private async restoreAll(): Promise<void> {
    if (!fs.existsSync(this.dataRoot)) return

    for (const entry of fs.readdirSync(this.dataRoot, { withFileTypes: true })) {
      if (this.shuttingDown) return
      const sessionId = entry.name
      if (sessionId.startsWith(LOCK_FILE)) continue
      // Only tenant directories with a safe name are sessions; anything else is left alone, never deleted.
      if (!entry.isDirectory() || !resolveSessionDir(this.dataRoot, sessionId)) {
        this.log.warn({ entry: sessionId }, '[manager] ignoring non-session entry in data root')
        continue
      }
      // Idempotent: never open a second socket for a session already live in
      // this process — duplicate connections for one account make WhatsApp 401.
      if (this.sessions.has(sessionId)) continue

      await this.restoreOne(sessionId)
    }
  }

  /** Brings one stored session back; a second call meanwhile joins the first. */
  private restoreOne(sessionId: string): Promise<void> {
    let work = this.restoring.get(sessionId)
    if (!work) {
      work = this.restoreStored(sessionId).finally(() => this.restoring.delete(sessionId))
      this.restoring.set(sessionId, work)
    }
    return work
  }

  private async restoreStored(sessionId: string): Promise<void> {
    const sessionDir = path.join(this.dataRoot, sessionId)
    const metaPath = path.join(sessionDir, 'meta.json')

    if (!fs.existsSync(metaPath)) {
      this.wipe(sessionId)
      this.log.warn({ sessionId }, '[manager] incomplete session on disk (no meta.json) — wiped, not restored')
      return
    }

    // Bring the files in line with the state key before anything reads them: encrypt plaintext
    // ones (or decrypt, in rollback mode). A session whose files do not open with the configured
    // key is skipped and left exactly as it is — never wiped, it is a customer's linked number.
    try {
      const prepared = await prepareSessionState(sessionDir, this.keyring, this.log)
      if (!prepared.ok) return
    } catch (err) {
      this.log.error({ err, sessionId }, '[manager] could not prepare session state (not restored, files kept for the next boot)')
      return
    }

    // A dir with no linked WhatsApp creds was never fully paired (or was
    // half-wiped). Restoring it would spawn an unwatched QR nobody can scan — drop it.
    // isLinked rather than "wa_session exists": that folder is created before the first QR,
    // so an abandoned pairing leaves an empty one that used to pass this check.
    if (!isLinked(sessionDir, this.keyring)) {
      this.wipe(sessionId)
      this.log.warn({ sessionId }, '[manager] incomplete session on disk — wiped, not restored')
      return
    }

    if (this.shuttingDown) return

    let session: ConnectorSession | undefined
    try {
      const meta = readMeta(sessionDir, this.keyring) as SessionMeta
      const restored: ConnectorSession = new ConnectorSession(
        this.hubUrl,
        this.dataRoot,
        {
          sessionId: meta.sessionId,
          agentId: meta.agentId,
          // Both absent in meta.json written before tokens; the session then generates one.
          connectorToken: nonEmptyString(meta.connectorToken),
          pendingConnectorToken: nonEmptyString(meta.pendingConnectorToken),
          hosted: this.hosted,
        },
        {
          onRegistered: (m) => this.register(m, restored),
          onClosed: (id) => this.remove(id),
          onToken: (id, token) => this.persistToken(id, token),
          onPendingToken: (id, token) => this.persistPendingToken(id, token),
        },
      )
      session = restored
      this.sessions.set(meta.sessionId, restored)
      // start() only throws for a permanent answer. A hub that is down is retried by the session itself
      // in the background, so the session stays in the map (counted, reachable by DELETE) meanwhile.
      await restored.start()
      this.log.info({ sessionId: meta.sessionId }, '[manager] restore started')
    } catch (err) {
      // Don't leave a dead entry in the map if start() failed, nor its SignalR connection open:
      // left running it would keep auto-reconnecting and re-register on the hub with no WhatsApp behind it.
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
      if (session) await session.stop().catch(() => { /* ignore */ })

      // "Messenger account not found" comes from the hub (HubException) when the
      // account was deleted (e.g. via CMS). This session is permanently dead —
      // wipe it so it stops failing restore on every boot. start() throws nothing else that
      // is transient (those are retried inside the session), so anything else is unexpected.
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('account not found')) {
        this.wipe(sessionId)
        this.log.warn({ sessionId }, '[manager] account gone — wiped orphaned session')
      } else {
        this.log.error({ err, sessionId }, '[manager] failed to restore session (dropped from memory, files kept for the next boot)')
      }
    }
  }

  count(): number {
    return this.sessions.size
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}
