import * as path from 'path'
import * as signalR from '@microsoft/signalr'
import pino, { Logger } from 'pino'
import { DisconnectReason } from '@whiskeysockets/baileys'
import { decideReconnect } from './reconnectPolicy'
import { InboundImageContext, isLinked, WaSession } from './waSession'
import { afterHandshake, newConnectorToken, nextTokenToPresent, registerWithHub, secureAfterPair } from './hubHandshake'
import { resolveSessionDir } from './guards'
import { HubGate } from './hubGate'
import { InboundOutbox } from './inboundOutbox'
import { PendingPush, SentLedger } from './sentLedger'
import { retryUntil } from './retry'

/** Pause between attempts to reach the hub for a restored session; the last value repeats until it answers. */
const HUB_RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000]

/** The hub says the tenant no longer exists (deleted via CMS): permanent, so never worth retrying. */
function isAccountGone(err: unknown): boolean {
  return (err instanceof Error ? err.message : String(err)).includes('account not found')
}

/** How long a hub call waits for the connection to finish registering before it is skipped. */
const HUB_GATE_TIMEOUT_MS = 30_000

/** How long a message to send waits for the WhatsApp socket (a reconnect, a restart) before it is reported failed. */
const WA_SEND_WAIT_MS = 60_000

/**
 * How long after its push a message an earlier run did not get to WhatsApp is still sent; then it is reported
 * failed instead. Covers a restart and the reconnect after it, not an outage: an answer minutes late is worse than
 * one Messenger-BE says did not go.
 */
const PENDING_MAX_AGE_MS = 5 * 60_000

/** How long a logout waits for the WhatsApp socket: without one the device stays linked on the phone. */
const WA_LOGOUT_WAIT_MS = 15_000
/** The same for a Logout pushed over the hub: nobody waits for its answer, so it can wait longer. */
const WA_LOGOUT_PUSH_WAIT_MS = 10 * 60_000

/** How long an orderly stop waits for messages WhatsApp is being handed right now; the rest waits for the next run. */
const SHUTDOWN_SEND_WAIT_MS = 2_000
/** How long an orderly stop waits for inbound media being handled, then for the hub to take what is queued. */
const SHUTDOWN_WAIT_MS = 4_000
const SHUTDOWN_FLUSH_MS = 2_000

/** Pause between attempts to upload inbound media while Messenger-BE is away; then the upload is given up. */
const UPLOAD_RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000, 30000]

/** What a proxy answers while Messenger-BE restarts; its own answers (4xx, 500) are final. */
const UPLOAD_RETRY_STATUSES = new Set([502, 503, 504])

/**
 * How long a freshly paired session may sit showing QR codes nobody scans before it is given up.
 *
 * Baileys ends an unscanned QR series with a 408 roughly every three minutes, and every 408 used to
 * be retried — so a wizard closed halfway left a session generating QRs for nobody until the process
 * died. One did, for a week. Ten minutes is several QR series: ample for a person holding the phone,
 * and short enough that an abandoned one is gone before anyone notices it.
 */
const UNLINKED_PAIRING_TTL_MS = (() => {
  const minutes = Number(process.env.UNLINKED_PAIRING_TTL_MINUTES ?? 10)
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : 10) * 60_000
})()

/**
 * A file name whose extension matches the picture, because Dialog-BE reads the MIME type back off
 * the stored file's extension when it builds the model's content part — a picture stored under the
 * wrong one arrives as an unreadable attachment rather than as something to look at.
 *
 * Falls back to `.jpg`, which is what a WhatsApp photo almost always is.
 */
function imageFileName(mimeType: string): string {
  const type = (mimeType || '').split(';')[0].trim().toLowerCase()

  const extensions: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/heic': 'heic',
    'image/heif': 'heif',
  }

  return `image.${extensions[type] ?? 'jpg'}`
}

/**
 * A file name whose extension matches the audio, because the transcription provider infers the
 * container from it and rejects a mismatch outright — a WhatsApp voice note named `.webm` fails
 * with an HTTP 400 rather than being sniffed and accepted.
 *
 * Falls back to `.ogg`, which is what WhatsApp voice notes actually are. A guess is unavoidable
 * when the mime type is missing, and that is the one worth making.
 */
function voiceNoteFileName(mimeType: string): string {
  const type = (mimeType || '').split(';')[0].trim().toLowerCase()

  const extensions: Record<string, string> = {
    'audio/ogg': 'ogg',
    'audio/opus': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/mp4': 'm4a',
    'audio/m4a': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'm4a',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
    'audio/amr': 'amr',
  }

  return `voice-note.${extensions[type] ?? 'ogg'}`
}

export interface SessionMeta {
  sessionId: string
  agentId: string
  hubUrl: string
  /** Proves to Messenger-BE that this connector owns the session. Absent in meta.json from before tokens. */
  connectorToken?: string
  /**
   * A self-generated token presented to the hub but not yet confirmed. Reused on every handshake
   * until the hub answers; never used as the DELETE bearer or upload header. Absent in older files.
   */
  pendingConnectorToken?: string
}

export interface ConnectorSessionHandlers {
  /** Called once Pair succeeds and the real sessionId/agentId are known. */
  onRegistered: (meta: SessionMeta) => void
  /** Called when the session is finished for good — logged out, or a pairing nobody completed. */
  onClosed: (sessionId: string) => void
  /** Called when the session generated its own token and the hub accepted it, so it can be persisted. */
  onToken: (sessionId: string, token: string) => void
  /** Called before a newly generated token is first presented, so it survives a restart as pending. */
  onPendingToken: (sessionId: string, token: string) => void
}

/**
 * One tenant's connection: a single SignalR connection to Messenger-BE's
 * ConnectorHub plus a single Baileys WhatsApp session. Mirrors the single-session
 * `hub.ts` flow (Pair / Reconnect / QrGenerated / Connected / MessageInbound /
 * SendMessage), but scoped to an instance so the server can run many at once.
 *
 * The WhatsApp state directory is keyed by sessionId under `dataRoot`, so it is
 * only known after Pair returns (fresh sessions) or is passed in (restored ones).
 */
export class ConnectorSession {
  private connection: signalR.HubConnection | null = null
  private wa: WaSession | null = null
  private sessionId: string | null
  private agentId: string
  private waStarted = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  // Consecutive failed reconnects since the socket was last open; drives the backoff.
  private reconnectAttempt = 0
  // When this session started waiting for its first QR scan; null once WhatsApp has linked it,
  // and for restored sessions, which only come back when they were already linked.
  private unlinkedSince: number | null = null
  // The per-session token presented to the hub and on uploads. Never logged.
  private connectorToken: string | undefined
  // Generated and presented but not yet confirmed by the hub; never used as a credential here.
  private pendingToken: string | undefined
  // Set when the hub rejected our token, or refused this session as needing a secure reconnect: the
  // session stays idle (no retry, no WhatsApp) until it is re-paired or the connector is updated.
  private blocked = false
  // Set by stop(): ends any retry loop and keeps a late-finishing attempt from starting WhatsApp.
  private cancelled = false
  // Closed until the connection is registered with the hub (Pair / Reconnect / ReconnectSecure done).
  private readonly gate = new HubGate()
  // Open while the WhatsApp socket is.
  private readonly waGate = new HubGate()
  // Inbound messages on their way to the hub; created once the session's directory is known.
  private outbox: InboundOutbox | null = null
  // WhatsApp closed the socket for good (replaced, forbidden): waiting for it is pointless.
  private waTerminal = false
  // The socket has been open at least once in this process.
  private waOpened = false
  // Messenger-BE predates MessageFailed.
  private messageFailedUnknown = false
  // Messages being handed to WhatsApp right now, by Messenger-BE's id for them. Messenger-BE pushes a message again
  // when it cannot tell whether its first push arrived; this and the ledger keep it from reaching WhatsApp twice.
  private readonly sendingById = new Map<string, Promise<string>>()
  // Messages being sent and sent, by the same id, kept on disk across restarts; opened once the directory is known.
  private sent: SentLedger | null = null
  // What an earlier run left unsent has been taken up (once per process).
  private resumed = false
  // Calls handing a message to WhatsApp right now: an orderly stop lets them finish before it closes the socket.
  private readonly waCalls = new Set<Promise<unknown>>()
  private readonly log: Logger

  constructor(
    private readonly hubUrl: string,
    private readonly dataRoot: string,
    private readonly opts: {
      code?: string
      sessionId?: string
      agentId?: string
      connectorToken?: string
      pendingConnectorToken?: string
      /**
       * Whether this runs on the hosted server (the default). Only a hosted session declares itself
       * to the hub: that flag makes a channel eligible for the idle sweep and labels it "public
       * server". A connector a customer runs on their own machine passes false.
       */
      hosted?: boolean
    },
    private readonly handlers: ConnectorSessionHandlers,
  ) {
    this.sessionId = opts.sessionId ?? null
    this.agentId = opts.agentId ?? ''
    this.connectorToken = opts.connectorToken || undefined
    this.pendingToken = opts.pendingConnectorToken || undefined
    this.log = pino({ level: process.env.LOG_LEVEL ?? 'info' }).child({ session: opts.sessionId ?? 'pairing' })
  }

  getSessionId(): string | null {
    return this.sessionId
  }

  /** The token this session presents, or undefined when it has none yet. */
  getConnectorToken(): string | undefined {
    return this.connectorToken
  }

  /**
   * Re-register with the hub, presenting this session's token (or a freshly generated one, which is
   * persisted once the hub accepts it). Returns false when the hub rejected the token, or answered
   * that the session requires a secure reconnect: the session is then blocked and torn down to idle -
   * never retried, so a final answer cannot loop against the hub.
   */
  private async handshake(connection: signalR.HubConnection): Promise<boolean> {
    if (!this.sessionId) return false
    const sessionId = this.sessionId
    const next = nextTokenToPresent(this.connectorToken, this.pendingToken)
    if (next.shouldPersistPending) {
      // Remembered before it is shown to the hub, so a lost reply or a restart re-presents the same token.
      this.pendingToken = next.token
      this.handlers.onPendingToken(sessionId, next.token)
    }
    const result = await registerWithHub(connection, sessionId, next.token)

    if (result === 'rejected') {
      if (!this.blocked) {
        this.log.error('[hub] connector token rejected - session left idle until it is paired again')
      }
      this.blocked = true
      await this.stop()
      return false
    }
    if (result === 'secure-required') {
      if (!this.blocked) {
        this.log.error(
          '[hub] Messenger-BE refused this session: it requires a secure reconnect - session left idle. ' +
            'Update the connector to the latest release; if this persists after the update, pair the number again.',
        )
      }
      this.blocked = true
      await this.stop()
      return false
    }

    // Only a token the server really registered is kept; after a legacy Reconnect the session stays
    // unsecured exactly as before tokens (no header, revocable without a bearer); the pending token is
    // kept for when the server is upgraded, but never used as a credential.
    if (afterHandshake(result, next.token === this.connectorToken).promote) {
      this.connectorToken = next.token
      this.pendingToken = undefined
      this.handlers.onToken(sessionId, next.token)
    }
    this.gate.open()
    return true
  }

  /**
   * Invoke a hub method once the connection is registered. Never used for Pair / Reconnect /
   * ReconnectSecure, which are what open the gate. When the gate does not open in time the call is
   * skipped with a warning (resolves undefined); errors from the invoke itself propagate to the caller
   * exactly as a direct invoke's would.
   */
  private hubInvoke(connection: signalR.HubConnection | null | undefined, method: string, ...args: unknown[]): Promise<unknown> {
    if (!connection) return Promise.resolve(undefined)
    // Synchronous fast path: when already registered the invoke happens in this very tick, so a caller
    // that follows it with stop() (Disconnected for an abandoned pairing) still sends before teardown.
    if (this.gate.isOpen) return connection.invoke(method, ...args)
    return this.gate.wait(HUB_GATE_TIMEOUT_MS).then((open) => {
      if (!open) {
        this.log.warn({ method }, '[hub] connection not registered in time - call skipped')
        return undefined
      }
      return connection.invoke(method, ...args)
    })
  }

  /** Header proving ownership of the session on the HTTP upload endpoints, when there is a token. */
  private uploadHeaders(): Record<string, string> | undefined {
    return this.connectorToken ? { 'X-Connector-Token': this.connectorToken } : undefined
  }

  private sessionDir(): string {
    if (!this.sessionId) throw new Error('sessionDir requested before sessionId is known')
    return path.join(this.dataRoot, this.sessionId)
  }

  /** Builds a fresh hub connection with every handler attached, and makes it the current one. */
  private buildConnection(): signalR.HubConnection {
    const connection = new signalR.HubConnectionBuilder()
      .withUrl(this.hubUrl)
      .withAutomaticReconnect({
        nextRetryDelayInMilliseconds: (ctx) => (ctx.elapsedMilliseconds < 60_000 ? 3000 : 10_000),
      })
      .configureLogging(signalR.LogLevel.Warning)
      .build()
    this.connection = connection

    connection.on(
      'SendMessage',
      async (payload: { to: string; text: string; quotedMessageId?: string; clientMessageId?: string }) => {
        if (!payload?.to || payload?.text == null) return
        await this.deliver(payload.clientMessageId, {
          kind: 'text',
          to: payload.to,
          text: payload.text,
          ...(payload.quotedMessageId ? { quotedMessageId: payload.quotedMessageId } : {}),
        })
      },
    )

    // Its own client method rather than a wider SendMessage signature, for the same reason
    // DeclareHosted is separate: SignalR matches by name and arity, and a connector that has
    // not been redeployed must keep working. Older connectors simply never receive this.
    connection.on(
      'SendReaction',
      async (payload: { to: string; emoji: string; targetMessageId: string }) => {
        if (!payload?.to || !payload?.targetMessageId) return
        try {
          await this.wa?.sendReaction(payload.to, payload.emoji ?? '', payload.targetMessageId)
        } catch (err) {
          this.log.error({ err, to: payload.to }, '[hub] send reaction failed')
        }
      },
    )

    /*
      A picture, to be delivered as a WhatsApp image message.

      Its own client method for the same reason SendReaction is, and the server only pushes it after
      DeclareImageSupport below — a connector without this handler would accept the push and drop it.

      The WhatsApp id is reported back the way a text message's is, so a reaction landing on a
      picture can still be traced to the answer it belonged to.
    */
    connection.on(
      'SendImageMessage',
      async (payload: { to: string; imageUrl: string; caption?: string; clientMessageId?: string }) => {
        if (!payload?.to || !payload?.imageUrl) return
        await this.deliver(payload.clientMessageId, {
          kind: 'image',
          to: payload.to,
          imageUrl: payload.imageUrl,
          caption: payload.caption ?? '',
        })
      },
    )

    /*
      A spoken answer, to be delivered as a WhatsApp voice note.

      Its own client method for the same reason SendReaction is: a connector that has not been
      redeployed never registers this handler, and the push lands nowhere. Which is why the server
      only sends it after DeclareVoiceSupport — see declareVoiceSupport below.

      Nothing is reported back, not even a failure. The written answer has already been delivered by the time this
      arrives, so a failure here costs the spoken copy of something the user already has, and there
      is no id upstream needs: a reaction on a voice note is not something the agent can answer.
    */
    connection.on(
      'SendAudioMessage',
      async (payload: { to: string; audioBase64: string; seconds?: number; mimeType?: string; clientMessageId?: string }) => {
        if (!payload?.to || !payload?.audioBase64) return
        try {
          await this.sendOnce(payload.clientMessageId, undefined, () => this.withWa(WA_SEND_WAIT_MS, async (wa) => {
            await wa.sendAudioMessage(
              payload.to,
              payload.audioBase64,
              payload.seconds ?? 0,
              payload.mimeType ?? 'audio/ogg; codecs=opus',
            )
            return ''
          }))
        } catch (err) {
          this.log.error({ err, to: payload.to }, '[hub] send voice note failed')
        }
      },
    )

    /*
      Messenger-BE asking which LID a phone number answers to.

      A command down and a separate invoke back up, rather than a SignalR client result, because
      a connector that predates this simply never registers the handler — the server's push lands
      nowhere and the contact rules behave exactly as they did before. A client result would
      leave the server awaiting an answer that is never coming.
    */
    connection.on('ResolveLid', async (payload: { pn?: string }) => {
      const pn = payload?.pn
      const sessionId = this.sessionId

      if (!pn || !sessionId) {
        this.log.warn({ rawPayload: payload }, '[hub] ✖ ResolveLid payload missing "pn" — ignoring')
        return
      }

      this.log.info({ pn }, '[hub] ◀ ResolveLid command received from Messenger-BE')

      const lid = (await this.wa?.resolveLid(pn)) ?? null

      // Reported even when nothing was found, so the server can stop asking about a number
      // WhatsApp will not pair — silence here would have it retry on every list load forever.
      try {
        await this.hubInvoke(connection, 'LidResolved', sessionId, pn, lid ?? '')
      } catch (err) {
        this.log.error({ err, pn }, '[hub] ✖ Failed to report the LID lookup result')
      }
    })

    /*
      Messenger-BE telling us to walk out of a group an operator rejected.

      No answer goes back up. The server has already recorded the departure — it has to, because
      a connector that is offline never receives this at all — so an invoke here would only be
      confirming something already written. A failure is logged and left; the operator sees the
      agent is still in the group and can ask again.
    */
    connection.on('LeaveGroup', async (payload: { jid?: string }) => {
      const jid = payload?.jid

      if (!jid) {
        this.log.warn({ rawPayload: payload }, '[hub] ✖ LeaveGroup payload missing "jid" — ignoring')
        return
      }

      this.log.info({ jid }, '[hub] ◀ LeaveGroup command received from Messenger-BE')
      await this.wa?.leaveGroup(jid)
    })

    connection.on('GenerateQr', () => {
      this.log.info('[hub] GenerateQr — restarting Baileys')
      // Somebody asked for a fresh QR, so somebody is waiting to scan it.
      if (this.unlinkedSince !== null) this.unlinkedSince = Date.now()
      this.waGate.close()
      this.wa?.stop()
      this.waStarted = false
      this.initWa()
    })

    connection.on('Logout', async () => {
      this.log.info('[hub] Logout')
      await this.waitForWaBeforeLogout(WA_LOGOUT_PUSH_WAIT_MS)
      // Stopped or replaced while waiting: the session's files may be somebody else's by now.
      if (this.cancelled) return
      await this.wa?.logout()
      const id = this.sessionId
      if (id) this.handlers.onClosed(id)
      await this.stop()
    })

    // Tied to this very connection: a discarded one's late event must not close its successor's gate.
    connection.onreconnecting(() => { if (connection === this.connection) this.gate.close() })
    connection.onclose(() => { if (connection === this.connection) this.gate.close() })

    // One re-registration loop per session at a time: a second blip while it runs is covered by the
    // running loop, which only succeeds once the connection is usable again.
    let reRegistering = false
    connection.onreconnected(async () => {
      if (!this.sessionId || this.blocked || reRegistering) return
      const sessionId = this.sessionId
      reRegistering = true
      try {
        let accountGone = false
        // The gate stays closed (onreconnecting closed it) until handshake() succeeds and opens it.
        const registered = await retryUntil(
          async () => {
            try {
              return await this.handshake(connection)
            } catch (err) {
              // Tenant deleted: permanent. Any other failure (Cosmos 429, timeout, hub restarting) retries.
              if (isAccountGone(err)) {
                accountGone = true
                return false
              }
              throw err
            }
          },
          {
            delaysMs: HUB_RETRY_DELAYS_MS,
            isCancelled: () =>
              this.cancelled ||
              this.blocked ||
              connection !== this.connection ||
              connection.state === signalR.HubConnectionState.Disconnected,
            onError: (err, n) =>
              this.log.warn({ err, attempt: n }, '[hub] re-register after reconnect failed - retrying'),
          },
        )

        if (accountGone) {
          this.log.warn('[hub] account gone after reconnect - closing session')
          this.handlers.onClosed(sessionId)
          await this.stop()
          return
        }
        // undefined: cancelled / superseded. false: token rejected or secure reconnect required
        // (handshake already blocked and stopped it).
        if (!registered) return

        // Re-declared on every reconnect, not just at startup. Messenger-BE drops the
        // session's in-memory status when the connection goes, so a transport blip would
        // otherwise leave it reporting this channel as self-hosted — and the CMS would
        // quietly stop showing the idle-revocation warning until the process restarted.
        await this.declareHosted()
        await this.declareVoiceSupport()
        await this.declareReactionSupport()
    await this.declareReactionSupport()
        await this.declareImageSupport()
        await this.announceWaState()
      } catch (err) {
        this.log.error({ err }, '[hub] re-register after reconnect failed')
      } finally {
        reRegistering = false
      }
    })

    return connection
  }

  /**
   * Bring the session up.
   *
   * A new pairing (one-time code, no sessionId yet) fails fast, exactly as before: a person is waiting on
   * the HTTP request, the code is single-use, and an invalid code is an answer, not an outage.
   *
   * A restored session survives a hub that is down. The first attempt runs inline (so boot behaves as it
   * always did when the hub is up, and restore() still goes one session at a time); if it fails, start()
   * returns and the attempts continue in the background on {@link HUB_RETRY_DELAYS_MS} until the hub
   * answers or stop() is called. Terminal answers never retry: a rejected token leaves the session
   * blocked and idle, and "account not found" means the tenant is gone (thrown from the first attempt
   * so restore() wipes it; from a later one the session closes itself and the manager wipes it).
   */
  async start(): Promise<void> {
    if (!this.sessionId) {
      const connection = this.buildConnection()
      await connection.start()
      await this.pair()
      return
    }

    let attemptNo = 0
    let terminal: unknown
    let settleFirst!: () => void
    let failFirst!: (err: unknown) => void
    const first = new Promise<void>((resolve, reject) => {
      settleFirst = resolve
      failFirst = reject
    })

    const loop = retryUntil(
      async () => {
        attemptNo++
        try {
          await this.connectRestored()
        } catch (err) {
          // Never leak the half-built connection: left running it would auto-reconnect and register on
          // the hub with nothing behind it.
          await this.discardConnection()
          if (isAccountGone(err)) {
            terminal = err
            if (attemptNo === 1) failFirst(err)
            return
          }
          settleFirst()
          throw err
        }
        settleFirst()
      },
      {
        delaysMs: HUB_RETRY_DELAYS_MS,
        isCancelled: () => this.cancelled,
        onError: (err, n) =>
          this.log.warn({ err, attempt: n }, '[hub] could not bring the session up - retrying'),
      },
    )

    void loop
      .then(() => {
        // Cancelled before any attempt ran: nobody else would settle it, and restore() is awaiting it.
        settleFirst()
        if (terminal !== undefined && attemptNo > 1 && this.sessionId) {
          this.log.warn('[hub] account gone while retrying - closing session')
          this.handlers.onClosed(this.sessionId)
          return this.stop()
        }
      })
      .catch((err) => this.log.error({ err }, '[hub] retry loop failed'))

    await first
  }

  /**
   * One attempt to bring a restored session up. Throws on any failure; a rejected token or a
   * "requires a secure reconnect" answer is not one (the session is blocked and idle).
   */
  private async connectRestored(): Promise<void> {
    const connection = this.buildConnection()
    await connection.start()
    // stop() during the connect: it already closed the connection it knew about, never go on to register.
    if (this.cancelled) {
      await connection.stop().catch(() => { /* ignore */ })
      return
    }
    // Before the hub can push anything: a push of a message left unsent joins it instead of going out twice.
    this.resumePending()
    // Restored session - re-register straight away.
    if (!(await this.handshake(connection))) return
    if (this.cancelled) return
    await this.declareHosted()
    await this.declareVoiceSupport()
    await this.declareReactionSupport()
    await this.declareImageSupport()
    await this.announceWaState()
    if (this.cancelled) return
    this.openOutbox().load()
    if (!this.waStarted) this.initWa()
  }

  /**
   * Hands a text or a picture to WhatsApp once per id and reports how it went: MessageSent with WhatsApp's id, or
   * MessageFailed. One that could not go because this process is stopping is neither: it stays on disk and the next
   * run sends it.
   */
  private async deliver(clientMessageId: string | undefined, push: PendingPush, waitMs = WA_SEND_WAIT_MS): Promise<void> {
    let waMessageId: string
    try {
      waMessageId = await this.sendOnce(clientMessageId, push, () => this.withWa(waitMs, (wa) =>
        push.kind === 'image'
          ? wa.sendImageMessage(push.to, push.imageUrl, push.caption ?? '')
          : wa.sendMessage(push.to, push.text, push.quotedMessageId)))
    } catch (err) {
      if (this.cancelled && clientMessageId && this.sent?.pending().some((p) => p.clientMessageId === clientMessageId)) {
        this.log.warn({ clientMessageId, to: push.to }, '[hub] stopping before the message reached WhatsApp - kept, the next run sends it')
        return
      }
      if (push.kind === 'image') this.log.error({ err, to: push.to, imageUrl: push.imageUrl }, '[hub] send picture failed')
      else this.log.error({ err, to: push.to }, '[hub] send failed')
      await this.reportSendFailed(clientMessageId, err)
      return
    }

    // Reporting the real id back is what lets Messenger-BE recognise a reaction that later
    // lands on this message. Best-effort: the message itself has already been delivered, so a
    // failure here costs the ability to answer a reaction, not the answer.
    if (clientMessageId && waMessageId && this.sessionId) {
      try {
        await this.hubInvoke(this.connection, 'MessageSent', this.sessionId, clientMessageId, waMessageId)
      } catch (err) {
        this.log.warn({ err, waMessageId }, '[hub] MessageSent failed — reactions on this message cannot be traced')
      }
    }
  }

  /**
   * Sends a message once per id: a second push of the same id gets the first one's outcome, also after a restart.
   * With `push` the message is on disk until WhatsApp has it, so a run that stops first leaves it to the next one.
   * One that failed may be tried again. Without an id (an older Messenger-BE) every push is sent.
   */
  private sendOnce(clientMessageId: string | undefined, push: PendingPush | undefined, send: () => Promise<string>): Promise<string> {
    if (!clientMessageId) return send()
    const inFlight = this.sendingById.get(clientMessageId)
    if (inFlight) {
      this.log.info({ clientMessageId }, '[hub] message pushed again while it is being sent - not sent again')
      return inFlight
    }
    const ledger = this.openSentLedger()
    const waMessageId = ledger?.get(clientMessageId)
    if (waMessageId !== undefined) {
      this.log.info({ clientMessageId }, '[hub] message pushed again - already sent, not sent again')
      return Promise.resolve(waMessageId)
    }
    if (push) ledger?.begin(clientMessageId, push)
    const sending = send().then(
      (id) => {
        // Before the caller reports it, so whatever follows (MessageSent, a restart) already finds it.
        ledger?.record(clientMessageId, id ?? '')
        return id
      },
      (err) => {
        // Stopping: left on disk for the next run. Otherwise it is reported failed and may be pushed again.
        if (!this.cancelled) ledger?.forget(clientMessageId)
        throw err
      },
    )
    this.sendingById.set(clientMessageId, sending)
    const done = (): void => { this.sendingById.delete(clientMessageId) }
    sending.then(done, done)
    return sending
  }

  /** The ledger of sent ids, loaded on first use; null until the session's directory is known. */
  private openSentLedger(): SentLedger | null {
    if (!this.sent && this.sessionId) {
      this.sent = new SentLedger({ sessionDir: this.sessionDir(), log: this.log })
      try {
        this.sent.load()
      } catch (err) {
        // Its key does not open (or the disk refuses): remember from here on, in memory, rather than refuse to send.
        this.log.error({ err: (err as Error).message }, '[sent] earlier sent ids could not be read - a message pushed again may be sent again')
      }
    }
    return this.sent
  }

  /**
   * Sends what an earlier run took from Messenger-BE but did not get to WhatsApp, in the order it came, ahead of
   * anything pushed now. One too old for that is reported failed and forgotten.
   */
  private resumePending(): void {
    if (this.resumed) return
    this.resumed = true
    const ledger = this.openSentLedger()
    for (const { clientMessageId, push, at } of ledger?.pending() ?? []) {
      const waitMs = at + PENDING_MAX_AGE_MS - Date.now()
      if (waitMs <= 0) {
        this.log.error({ clientMessageId, to: push.to }, '[hub] a message left unsent by the last run is too old to send - reported failed')
        ledger!.forget(clientMessageId)
        void this.reportSendFailed(clientMessageId, new Error('The connector restarted and the message was too old to send afterwards.'))
        continue
      }
      this.log.info({ clientMessageId, to: push.to }, '[hub] sending a message the last run did not get to WhatsApp')
      void this.deliver(clientMessageId, push, waitMs)
    }
  }

  /** Runs `call` on the WhatsApp session once its socket is open; an orderly stop waits for it to finish. */
  private async withWa<T>(waitMs: number, call: (wa: WaSession) => Promise<T>): Promise<T> {
    const wa = await this.openWa(waitMs)
    // Stopping: the socket is about to close, and this one is on disk for the next run.
    if (this.cancelled) throw new Error('The connector is stopping')
    const calling = call(wa)
    this.waCalls.add(calling)
    const done = (): void => { this.waCalls.delete(calling) }
    calling.then(done, done)
    return calling
  }

  /** The WhatsApp session once its socket is open; throws when it does not open in time. */
  private async openWa(waitMs = WA_SEND_WAIT_MS): Promise<WaSession> {
    if (!(await this.waGate.wait(waitMs)) || !this.wa) throw new Error('WhatsApp is not connected')
    return this.wa
  }

  /**
   * Tell Messenger-BE a message it pushed here did not reach WhatsApp. Its own hub method, like the
   * Declare* ones: a Messenger-BE that predates it answers that it does not exist, and is not asked again.
   */
  private async reportSendFailed(clientMessageId: string | undefined, cause: unknown): Promise<void> {
    if (!this.sessionId || this.cancelled || this.messageFailedUnknown) return
    const reason = (cause instanceof Error ? cause.message : String(cause)).slice(0, 200)
    try {
      await this.hubInvoke(this.connection, 'MessageFailed', this.sessionId, clientMessageId ?? '', reason)
    } catch (err) {
      if (/method does not exist/i.test(err instanceof Error ? err.message : String(err))) this.messageFailedUnknown = true
      this.log.warn({ err }, '[hub] MessageFailed could not be reported')
    }
  }

  /** Waits for the socket to open when it is on its way up; a logout without one leaves the device linked. */
  private async waitForWaBeforeLogout(timeoutMs: number): Promise<void> {
    if (this.waGate.isOpen || this.waTerminal || this.blocked || this.cancelled) return
    if (this.unlinkedSince !== null || !isLinked(this.sessionDir())) return
    await this.waGate.wait(timeoutMs)
  }

  private openOutbox(): InboundOutbox {
    if (!this.outbox) {
      this.outbox = new InboundOutbox({
        sessionDir: this.sessionDir(),
        gate: this.gate,
        deliver: (method, payload) =>
          this.connection ? this.connection.invoke(method, payload) : Promise.reject(new Error('hub connection closed')),
        isConnected: () => this.connection?.state === signalR.HubConnectionState.Connected,
        log: this.log,
      })
    }
    return this.outbox
  }

  /** Stop and forget the connection of a failed attempt so nothing leaks between retries. */
  private async discardConnection(): Promise<void> {
    const connection = this.connection
    this.connection = null
    this.gate.close()
    if (connection) await connection.stop().catch(() => { /* ignore */ })
  }

  /**
   * Tell Messenger-BE this session lives on the hosted server, so it is eligible for the
   * idle sweep that revokes abandoned pairings.
   *
   * Skipped when the session was created with `hosted: false` (the connector a customer runs
   * on their own machine), which is what keeps self-hosted sessions out of the sweep. Sent as its own call rather than an extra argument on Pair/Reconnect so older
   * connectors keep working: SignalR matches hub methods by name and arity, and widening
   * either signature would break every client that has not been redeployed.
   *
   * Failure is not fatal. The worst case is a hosted session that goes unswept until the
   * next reconnect re-declares it — far better than refusing to serve messages.
   */
  private async declareHosted(): Promise<void> {
    if (!this.sessionId || this.opts.hosted === false) return

    try {
      await this.hubInvoke(this.connection, 'DeclareHosted', this.sessionId)
      this.log.info('[hub] declared as hosted connector session')
    } catch (err) {
      this.log.warn({ err }, '[hub] DeclareHosted failed — session will not be swept for idleness')
    }
  }

  /**
   * Tell Messenger-BE this build understands voice notes, so it may push spoken answers here.
   *
   * It has to be declared. SignalR resolves client methods by name, so a `SendAudioMessage` push
   * to a connector with no handler for it is accepted and then dropped in complete silence — the
   * server would record a voice note it never sent, and the user would be left waiting for it.
   *
   * Re-declared on every reconnect for the same reason as `declareHosted`: the server holds this in
   * memory, so a transport blip or a deployment loses it. Losing it is safe — the channel falls
   * back to text-only answers — but it stays lost until something says otherwise.
   *
   * Failure is not fatal. The worst case is a channel that answers in writing only, which is what
   * every channel did before this existed.
   */
  private async declareVoiceSupport(): Promise<void> {
    if (!this.sessionId) return

    try {
      await this.hubInvoke(this.connection, 'DeclareVoiceSupport', this.sessionId)
      this.log.info('[hub] declared voice-note support')
    } catch (err) {
      // Expected, and harmless, against a Messenger-BE that predates voice notes: the hub method
      // does not exist there, so this throws and the channel simply stays text-only.
      this.log.warn({ err }, '[hub] DeclareVoiceSupport failed — answers will be text only')
    }
  }

  /**
   * Tell Messenger-BE this build can put an emoji reaction on a message, so it may push one here.
   *
   * Same reason as voice and pictures: SignalR resolves client methods by name, so a `SendReaction`
   * push to a connector without the handler is accepted and dropped in silence — and an answer given
   * as a reaction alone would reach nobody. Messenger-BE therefore only lets a self-hosted channel
   * react once it has heard this. Re-declared on every reconnect because the server keeps it in memory.
   *
   * Failure is not fatal: against a Messenger-BE that predates the method this throws, and the
   * channel simply answers in writing, as it always did.
   */
  private async declareReactionSupport(): Promise<void> {
    if (!this.sessionId) return

    try {
      await this.hubInvoke(this.connection, 'DeclareReactionSupport', this.sessionId)
      this.log.info('[hub] declared reaction support')
    } catch (err) {
      this.log.warn({ err }, '[hub] DeclareReactionSupport failed — answers will not use reactions')
    }
  }

  /**
   * Tell Messenger-BE this build can send a picture, so it may push one here.
   *
   * Declared for the same reason voice support is: SignalR resolves client methods by name, so a
   * `SendImageMessage` push to a connector with no handler for it is accepted and then dropped in
   * silence. Without this the server keeps doing what it always did — sending the picture's URL as
   * text, which at least arrives.
   */
  private async declareImageSupport(): Promise<void> {
    if (!this.sessionId) return

    try {
      await this.hubInvoke(this.connection, 'DeclareImageSupport', this.sessionId)
      this.log.info('[hub] declared picture support')
    } catch (err) {
      // Expected, and harmless, against a Messenger-BE that predates outbound pictures: the hub
      // method does not exist there, so this throws and pictures stay links.
      this.log.warn({ err }, '[hub] DeclareImageSupport failed — pictures will be sent as links')
    }
  }

  /**
   * Uploads a voice note to Messenger-BE and returns the words it came back with.
   *
   * Over HTTP rather than the hub, because Messenger-BE's SignalR runs with the default 32 KB
   * receive limit and a voice note of any length exceeds it once base64 has added its third.
   *
   * The reply also decides whether transcription should have happened at all — `enabled: false`
   * means this channel is not set up for voice notes, or the note was too long to pay for. Null
   * either way: the caller drops the message, which is what an untranscribed voice note has always
   * done.
   */
  /**
   * Uploads a picture to Messenger-BE and returns the URL it can be read from.
   *
   * Over HTTP rather than the hub, for the same reason the voice note is: Messenger-BE's SignalR
   * runs with a 32 KB receive limit that a photo clears several times over, and bytes on that
   * channel would compete with every control message the server steers this connector with.
   *
   * The reply also decides whether the picture should have been processed at all — `enabled: false`
   * means this deployment has pictures switched off, the picture was too large, or it was
   * captionless chatter in a room that never addressed the agent. Null in every such case, and the
   * caller then submits the message without it.
   */
  private async hostImage(
    image: Buffer,
    mimeType: string,
    messageId: string,
    context: InboundImageContext,
  ): Promise<string | null> {
    if (!this.sessionId) return null

    try {
      const form = new FormData()

      form.append('file', new Blob([new Uint8Array(image)], { type: mimeType }), imageFileName(mimeType))
      form.append('messageId', messageId)
      // The sender, so Dialog-BE can bill the guardrail check it runs on this picture to the
      // conversation it belongs to.
      form.append('from', context.from)
      // What the endpoint's cost guard reads. Only this side knows whether the room addressed us.
      form.append('isGroup', String(context.isGroup))
      form.append('isAddressedToBot', String(context.isAddressedToBot))
      form.append('hasText', String(context.hasText))

      const response = await this.upload('inbound-image', form)

      if (!response.ok) {
        this.log.warn(
          { status: response.status, messageId },
          '[hub] ✖ picture upload refused — message forwarded without it',
        )

        return null
      }

      const result = (await response.json()) as { enabled?: boolean; url?: string; reason?: string }

      if (!result.enabled) {
        this.log.info(
          { messageId, reason: result.reason ?? 'unknown' },
          '[hub] picture not hosted — the channel did not want it',
        )

        return null
      }

      const url = (result.url ?? '').trim()

      if (!url) {
        this.log.warn({ messageId }, '[hub] ✖ picture hosted to nothing — message forwarded without it')
        return null
      }

      this.log.info({ messageId, url }, '[hub] ✔ picture hosted')

      return url
    } catch (err) {
      this.log.error({ err, messageId }, '[hub] ✖ picture upload failed — message forwarded without it')

      return null
    }
  }

  /**
   * Uploads a document to Messenger-BE and returns the URL it can be read from.
   *
   * Its own method rather than a flag on `hostImage`, because the two are refused for different
   * reasons — a picture by format and size, a document by whether its text can be extracted at all
   * — and the endpoint that answers each is a different one.
   */
  private async hostDocument(
    document: Buffer,
    mimeType: string,
    fileName: string,
    messageId: string,
    context: InboundImageContext,
  ): Promise<string | null> {
    if (!this.sessionId) return null

    try {
      const form = new FormData()

      form.append('file', new Blob([new Uint8Array(document)], { type: mimeType }), fileName || 'document.pdf')
      form.append('messageId', messageId)
      // The sender's own name for the file, which is both what decides how it is processed (the
      // extension) and what the agent will call it when it answers.
      form.append('fileName', fileName)
      form.append('from', context.from)
      form.append('isGroup', String(context.isGroup))
      form.append('isAddressedToBot', String(context.isAddressedToBot))
      form.append('hasText', String(context.hasText))

      const response = await this.upload('inbound-document', form)

      if (!response.ok) {
        this.log.warn(
          { status: response.status, messageId, fileName },
          '[hub] ✖ document upload refused — message forwarded without it',
        )

        return null
      }

      const result = (await response.json()) as { enabled?: boolean; url?: string; reason?: string }

      if (!result.enabled) {
        this.log.info(
          { messageId, fileName, reason: result.reason ?? 'unknown' },
          '[hub] document not hosted — the channel did not want it',
        )

        return null
      }

      const url = (result.url ?? '').trim()

      if (!url) {
        // Includes the honest failure: a PDF whose text could not be extracted is refused upstream,
        // and there is nothing for the agent to read in it.
        this.log.warn(
          { messageId, fileName },
          '[hub] ✖ document hosted to nothing — message forwarded without it',
        )

        return null
      }

      this.log.info({ messageId, fileName, url }, '[hub] ✔ document hosted')

      return url
    } catch (err) {
      this.log.error(
        { err, messageId, fileName },
        '[hub] ✖ document upload failed — message forwarded without it',
      )

      return null
    }
  }

  private async transcribeVoiceNote(
    audio: Buffer,
    mimeType: string,
    seconds: number,
    messageId: string,
  ): Promise<string | null> {
    if (!this.sessionId) return null

    try {
      const form = new FormData()

      // The extension is what the transcription provider infers the container from, and it rejects
      // a mismatch outright — so it is derived from what WhatsApp actually said the audio is,
      // never assumed.
      form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), voiceNoteFileName(mimeType))
      form.append('messageId', messageId)
      form.append('seconds', String(seconds))

      const response = await this.upload('inbound-audio', form)

      if (!response.ok) {
        this.log.warn(
          { status: response.status, messageId, seconds },
          '[hub] ✖ voice note upload refused — message dropped',
        )

        return null
      }

      const result = (await response.json()) as { enabled?: boolean; text?: string; reason?: string }

      if (!result.enabled) {
        this.log.info(
          { messageId, seconds, reason: result.reason ?? 'unknown' },
          '[hub] voice note not transcribed — the channel is not set up for it',
        )

        return null
      }

      const text = (result.text ?? '').trim()

      if (!text) {
        this.log.info({ messageId, seconds }, '[hub] voice note transcribed to nothing — message dropped')
        return null
      }

      this.log.info({ messageId, seconds, textLength: text.length }, '[hub] ✔ voice note transcribed')

      return text
    } catch (err) {
      this.log.error({ err, messageId, seconds }, '[hub] ✖ voice note transcription failed')

      return null
    }
  }

  /**
   * POSTs inbound media. A Messenger-BE that is away (no answer, or a proxy's 502/503/504) is tried again for
   * a while, because giving up drops the voice note or the picture for good.
   */
  private async upload(endpoint: string, form: FormData): Promise<Response> {
    for (let n = 0; ; n++) {
      const last = n >= UPLOAD_RETRY_DELAYS_MS.length || this.cancelled
      try {
        const response = await fetch(`${this.apiBaseUrl()}/api/baileys/${this.sessionId}/${endpoint}`, {
          method: 'POST',
          headers: this.uploadHeaders(),
          body: form,
        })
        if (last || !UPLOAD_RETRY_STATUSES.has(response.status)) return response
        this.log.warn({ endpoint, status: response.status, attempt: n + 1 }, '[hub] upload not answered - retrying')
      } catch (err) {
        if (last) throw err
        this.log.warn({ err, endpoint, attempt: n + 1 }, '[hub] upload failed - retrying')
      }
      await new Promise((resolve) => setTimeout(resolve, UPLOAD_RETRY_DELAYS_MS[n]))
    }
  }

  /**
   * The HTTP root of the Messenger-BE that serves this session's hub.
   *
   * Derived from the hub URL rather than configured separately, so there is exactly one address to
   * point at an environment — and so a connector aimed at a developer's own machine, a direct App
   * Service URL, or an APIM front door all reach the matching API without a second setting to keep
   * in step.
   */
  private apiBaseUrl(): string {
    return this.hubUrl.replace(/\/hubs\/connector\/?$/i, '')
  }

  /**
   * Re-report the live WhatsApp link to Messenger-BE after (re)attaching to the hub.
   *
   * Messenger-BE keeps connector state in an in-memory registry, so every restart — i.e. every
   * deployment — wipes IsConnected and PhoneNumber. SignalR reconnects and `Reconnect` restores the
   * ConnectionId, but nothing restores those two fields: they are only ever set by `Connected`,
   * which this connector sends from Baileys' `connection.update`. When the WhatsApp socket itself
   * never dropped that event never fires again, so the server would keep reporting
   * `isConnected:false` until the next WhatsApp-level reconnect — days, potentially. Announcing the
   * state we already hold closes that window.
   */
  private async announceWaState(): Promise<void> {
    const phone = this.wa?.connectedPhoneNumber

    if (!this.sessionId || !phone) return

    try {
      await this.hubInvoke(this.connection, 'Connected', this.sessionId, phone)
      this.log.info({ phone }, '[hub] re-announced WhatsApp link after hub reconnect')
    } catch (err) {
      this.log.error({ err }, '[hub] re-announce of WhatsApp link failed')
    }
  }

  private async pair(): Promise<void> {
    if (!this.connection) throw new Error('connection not initialised')
    if (!this.opts.code) throw new Error('no pairing code and no sessionId')

    const result = await this.connection.invoke<{ sessionId: string; agentId: string }>('Pair', this.opts.code)
    // Defence in depth: the id names a directory under dataRoot, so its shape is never trusted.
    if (!resolveSessionDir(this.dataRoot, result?.sessionId ?? '')) {
      throw new Error('Pair returned an unsafe session id - refusing to use it')
    }
    this.sessionId = result.sessionId
    this.agentId = result.agentId

    // Secure the session on this same connection with a token of our own, BEFORE the gate opens: a
    // Messenger-BE that enforces tokens refuses every event (QrGenerated, Connected, ...) from a
    // connection that has not completed ReconnectSecure, so continuing unsecured would leave the
    // pairing wizard waiting for a QR that never arrives. A transient failure ("temporarily
    // unavailable", a timeout) is retried with the same token on this connection - Pair's
    // registration survives a refused attempt, and the server may already hold the token (lost reply).
    // The token is kept as pending first, so a transport reconnect meanwhile presents the same one.
    // Only an old Messenger-BE without ReconnectSecure continues unsecured, exactly as before tokens.
    const connection = this.connection
    const token = newConnectorToken()
    this.pendingToken = token
    const secured = await secureAfterPair(connection, this.sessionId, {
      token,
      isCancelled: () =>
        this.cancelled || connection !== this.connection || connection.state !== signalR.HubConnectionState.Connected,
      onRetry: (err, attempt) =>
        this.log.warn({ err, attempt }, '[hub] securing the session after pairing failed - retrying with the same token'),
    })
    if (secured.outcome === 'rejected') {
      if (!this.blocked) {
        this.log.error({ sessionId: this.sessionId }, '[hub] connector token rejected right after pairing - not starting WhatsApp')
      }
      this.blocked = true
      // Thrown so the pairing request reports failure and the manager discards this session; nothing retries.
      throw new Error('Connector token rejected after pairing')
    }
    if (secured.outcome === 'secure-required') {
      if (!this.blocked) {
        this.log.error(
          { sessionId: this.sessionId },
          '[hub] Messenger-BE requires a secure reconnect and refused it right after pairing - not starting WhatsApp. Update the connector to the latest release and pair again.',
        )
      }
      this.blocked = true
      throw new Error('Messenger-BE requires a secure reconnect: update the connector and pair again')
    }
    if (secured.outcome === 'failed') {
      // Not opened unsecured: with tokens enforced its events would be refused. The pairing fails so the
      // person retries it; the manager discards this session.
      this.log.error(
        { err: secured.error, attempts: secured.attempts, sessionId: this.sessionId },
        '[hub] could not secure the session after pairing - pairing failed, try again with a new code',
      )
      throw new Error('Could not secure the session after pairing. Try again with a new pairing code.')
    }
    // Pair registered this connection and ReconnectSecure completed (or the server predates it).
    this.gate.open()
    if (secured.outcome === 'secured') {
      this.connectorToken = secured.token
      this.pendingToken = undefined
    } else {
      // An old server stored nothing: no pending token, exactly as before.
      this.pendingToken = undefined
      this.log.info('[hub] Messenger-BE predates connector tokens - session left unsecured')
    }

    this.log.info({ sessionId: this.sessionId, secured: this.connectorToken !== undefined }, '[hub] paired')
    this.handlers.onRegistered({
      sessionId: this.sessionId,
      agentId: this.agentId,
      hubUrl: this.hubUrl,
      connectorToken: this.connectorToken,
      pendingConnectorToken: this.pendingToken,
    })
    await this.declareHosted()
    await this.declareVoiceSupport()
    await this.declareReactionSupport()
    await this.declareImageSupport()
    this.unlinkedSince = Date.now()
    this.reconnectAttempt = 0
    this.initWa()
  }

  /**
   * Whether this close means the pairing was abandoned: a QR series ran out (408), the session has
   * never been linked, and it has been waiting longer than {@link UNLINKED_PAIRING_TTL_MS}.
   *
   * Only a 408 counts. Right after a scan WhatsApp closes the socket with 515 (restart required)
   * and Baileys may still be writing the new creds — judging that close by the disk could throw
   * away a number that was linked a second ago.
   */
  private pairingAbandoned(statusCode: number | undefined): boolean {
    if (this.unlinkedSince === null || statusCode !== DisconnectReason.timedOut) return false
    if (Date.now() - this.unlinkedSince < UNLINKED_PAIRING_TTL_MS) return false
    return !isLinked(this.sessionDir())
  }

  private initWa(): void {
    if (this.waStarted || !this.sessionId || this.blocked || this.cancelled) return
    this.waStarted = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    const sessionId = this.sessionId
    const conn = this.connection
    const outbox = this.openOutbox()
    this.waTerminal = false
    this.wa = new WaSession(this.sessionDir(), sessionId)

    this.wa
      .start({
        onQr: (qr) => {
          this.hubInvoke(conn, 'QrGenerated', sessionId, qr).catch((err) => this.log.error({ err }, '[hub] QrGenerated failed'))
        },
        onConnected: (phone) => {
          this.log.info({ phone }, '[wa] connected')
          this.unlinkedSince = null
          this.reconnectAttempt = 0
          this.waOpened = true
          this.waGate.open()
          this.hubInvoke(conn, 'Connected', sessionId, phone).catch((err) => this.log.error({ err }, '[hub] Connected failed'))
        },
        onDisconnected: (reason, shouldReconnect, statusCode) => {
          this.waStarted = false
          this.waGate.close()
          if (this.pairingAbandoned(statusCode)) {
            // Nobody scanned any QR in time — the wizard was closed, or the user paired another
            // way. Retrying would only keep generating QRs for nobody, and nothing upstream can
            // clean this up: no channel was ever created for it. Tear it down and let the manager
            // wipe it, exactly as a logout does.
            this.log.warn({ minutes: UNLINKED_PAIRING_TTL_MS / 60_000 }, '[wa] QR never scanned — pairing abandoned, removing and wiping session')
            this.hubInvoke(conn, 'Disconnected', sessionId, 'pairing abandoned (QR never scanned)').catch(() => { /* hub may be offline */ })
            this.handlers.onClosed(sessionId)
            void this.stop()
            return
          }
          this.hubInvoke(conn, 'Disconnected', sessionId, reason).catch(() => { /* hub may be offline */ })
          if (shouldReconnect) {
            const decision = decideReconnect(statusCode, this.reconnectAttempt)
            if (!decision.reconnect) {
              // Another device took this session over (440), or WhatsApp refused it (403/411).
              // Retrying only fights the other side. Leave it offline; creds are NOT wiped.
              this.waTerminal = true
              this.log.error({ statusCode, reason: decision.reason }, '[wa] terminal close — not reconnecting, session left offline')
              return
            }
            // One pending reconnect at a time: a replaced timer is the same reconnect, not a new attempt.
            if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
            else this.reconnectAttempt++
            this.log.info({ attempt: this.reconnectAttempt, delayMs: decision.delayMs }, '[wa] scheduling reconnect')
            this.reconnectTimer = setTimeout(() => {
              this.reconnectTimer = null
              // stop() nulls the connection; never revive a stopped session.
              if (!this.connection) return
              this.initWa()
            }, decision.delayMs)
            return
          }
          // WhatsApp logged this device out (401 loggedOut). These creds are dead —
          // reconnecting only re-triggers the logout. Tear the session down and let
          // the manager wipe it, otherwise restore() resurrects it on every restart
          // and the account piles up dead linked-devices until WhatsApp 401s them all.
          this.log.warn('[wa] logged out (401) — removing and wiping session')
          this.handlers.onClosed(sessionId)
          void this.stop()
        },
        onMessage: (msg) => {
          outbox.add('MessageInbound', {
              sessionId,
              agentId: this.agentId,
              from: msg.from,
              // A new field on an existing payload, which SignalR resolves by method name and
              // arity — a connector predating this simply omits it, and the server reads the
              // absence as "no second address known" rather than as a contradiction.
              fromAlt: msg.fromAlt ?? '',
              text: msg.text,
              messageId: msg.messageId,
              quotedMessageId: msg.quotedMessageId ?? '',
              quotedText: msg.quotedText ?? '',
              isGroup: msg.isGroup ?? false,
              groupName: msg.groupName ?? '',
              // Null for a DM and for a group whose metadata is not known yet; Messenger-BE reads null
              // as unknown, which passes the Test server's group-size rule.
              groupParticipantCount: msg.groupParticipantCount ?? null,
              senderJid: msg.senderJid ?? '',
              senderName: msg.senderName ?? '',
              isAddressedToBot: msg.isAddressedToBot ?? true,
              mentionsOthers: msg.mentionsOthers ?? false,
              quotedFromAgent: msg.quotedFromAgent ?? false,
              // The text above is already the transcript. These two only say where it came from,
              // which is what makes the answer eligible to be spoken back.
              isVoiceNote: msg.isVoiceNote ?? false,
              voiceSeconds: msg.voiceSeconds ?? 0,
              // Already hosted, so this is a list of URLs rather than the pictures themselves. A
              // server predating the field ignores it, and the message reads as text-only — which
              // for a captioned picture is exactly what it used to be.
              imageUrls: msg.imageUrls ?? [],
              documents: msg.documents ?? [],
              unreadableAttachment: msg.unreadableAttachment ?? '',
            })
        },
        transcribeVoiceNote: (audio, mimeType, seconds, messageId) =>
          this.transcribeVoiceNote(audio, mimeType, seconds, messageId),
        hostImage: (image, mimeType, messageId, context) =>
          this.hostImage(image, mimeType, messageId, context),
        hostDocument: (document, mimeType, fileName, messageId, context) =>
          this.hostDocument(document, mimeType, fileName, messageId, context),
        onReaction: (reaction) => {
          outbox.add('ReactionInbound', {
              sessionId,
              agentId: this.agentId,
              from: reaction.from,
              fromAlt: reaction.fromAlt ?? '',
              emoji: reaction.emoji,
              targetMessageId: reaction.targetMessageId,
              targetFromMe: reaction.targetFromMe,
              targetText: reaction.targetText ?? '',
              reactorJid: reaction.reactorJid,
              reactorName: reaction.reactorName ?? '',
              isGroup: reaction.isGroup ?? false,
              groupName: reaction.groupName ?? '',
              isFromSelf: reaction.isFromSelf ?? false,
            })
        },
        onMembersJoined: (event) => {
          // Sent once and never retried (see InboundOutbox): `:latest` also reaches hubs without
          // GroupMembersJoined, and a join that cannot be handed over must not hold up messages.
          outbox.add('GroupMembersJoined', {
            sessionId,
            agentId: this.agentId,
            groupJid: event.groupJid,
            groupName: event.groupName,
            members: event.members,
            addedBy: event.addedBy,
          })
        },
      })
      .catch((err) => {
        this.log.error({ err }, '[wa] startup error')
        this.waStarted = false
      })
  }

  /**
   * Retire the session for good: hand WhatsApp a real logout first, then stop.
   *
   * `stop()` alone only closes the socket, so wiping the state directory afterwards leaves
   * the device still listed under "Linked devices" on the user's phone — a slot burned on
   * a session nobody can reach, and one of only four. `logout()` invalidates it upstream
   * and removes the credentials, which is what makes the next pairing start from a QR scan
   * as though the account had never been linked.
   *
   * A failed logout is swallowed: an unreachable WhatsApp must not block teardown, and the
   * local state is wiped either way. The exception is a session brought back from disk whose WhatsApp has
   * not come up yet (a restart in progress, a hub that is down): nothing is torn down and the answer is
   * false, because wiping it would leave the device linked with nobody left who can log it out.
   */
  async revoke(): Promise<boolean> {
    await this.waitForWaBeforeLogout(WA_LOGOUT_WAIT_MS)
    const comingUp = this.opts.sessionId && !this.waOpened && !this.waTerminal && !this.blocked && !this.cancelled
    if (comingUp && isLinked(this.sessionDir())) return false

    try {
      await this.wa?.logout()
    } catch (err) {
      this.log.warn({ err }, '[wa] logout failed during revoke — tearing down anyway')
    }

    await this.stop()
    return true
  }

  /**
   * Orderly stop of the process: the WhatsApp socket closes first (no logout, the link stays), what it
   * already delivered is handed over or kept on disk, then the hub connection closes.
   */
  async shutdown(): Promise<void> {
    this.cancelled = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // Nothing new goes to WhatsApp (what waits stays on disk for the next run); what is on its way finishes first,
    // so the socket never closes under a message WhatsApp may or may not have taken.
    this.waGate.close()
    if (this.waCalls.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.waCalls]),
        new Promise((resolve) => setTimeout(resolve, SHUTDOWN_SEND_WAIT_MS)),
      ])
    }
    const wa = this.wa
    wa?.stop()
    await wa?.settled(SHUTDOWN_WAIT_MS)
    await this.outbox?.flush(SHUTDOWN_FLUSH_MS)
    await this.stop()
  }

  async stop(): Promise<void> {
    this.cancelled = true
    this.outbox?.stop()
    this.waGate.dispose()
    this.gate.dispose()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.wa?.stop()
    this.wa = null
    if (this.connection) {
      try {
        await this.connection.stop()
      } catch { /* ignore */ }
      this.connection = null
    }
  }
}
