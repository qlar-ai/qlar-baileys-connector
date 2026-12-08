import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Module from 'module'

// A hub connection and a WhatsApp session that are only objects: no network, no Baileys.
type Handler = (...args: any[]) => any
class FakeConnection {
  state = 'Connected'
  handlers = new Map<string, Handler>()
  invoked: [string, ...unknown[]][] = []
  answer: (method: string) => unknown = () => undefined
  reconnecting: Handler = () => undefined
  reconnected: Handler = () => undefined
  on(name: string, handler: Handler): void { this.handlers.set(name, handler) }
  onreconnecting(handler: Handler): void { this.reconnecting = handler }
  onreconnected(handler: Handler): void { this.reconnected = handler }
  onclose(): void { /* not used */ }
  async start(): Promise<void> { /* up */ }
  async stop(): Promise<void> { this.state = 'Disconnected' }
  async invoke(method: string, ...args: unknown[]): Promise<unknown> {
    this.invoked.push([method, ...args])
    return this.answer(method)
  }
  calls(method: string): unknown[][] {
    return this.invoked.filter(([m]) => m === method).map(([, ...args]) => args)
  }
}
class FakeWa {
  cb: any
  sent: string[] = []
  stopped = 0
  loggedOut = 0
  sendError: Error | undefined
  /** Resolves a text send; replaced to hold one up. */
  sendGate: Promise<void> = Promise.resolve()
  events: string[] = []
  connectedPhoneNumber: string | null = null
  constructor() { was.push(this) }
  async start(cb: unknown): Promise<void> { this.cb = cb }
  async sendImageMessage(): Promise<string> {
    this.sent.push('image')
    return 'wa-image'
  }
  async sendAudioMessage(): Promise<void> {
    this.sent.push('audio')
  }
  async sendMessage(_to: string, text: string): Promise<string> {
    await this.sendGate
    if (this.sendError) throw this.sendError
    this.sent.push(text)
    this.events.push('sent ' + text)
    return 'wa-' + text
  }
  async settled(): Promise<void> { /* nothing in flight */ }
  async logout(): Promise<void> { this.loggedOut++ }
  stop(): void {
    this.stopped++
    this.events.push('stopped')
  }
}
const was: FakeWa[] = []
let connection: FakeConnection
let linked = true
class Builder {
  withUrl() { return this }
  withAutomaticReconnect() { return this }
  configureLogging() { return this }
  build() { return connection }
}
const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, ...rest: unknown[]) {
  if (request === './waSession') return { WaSession: FakeWa, isLinked: () => linked }
  if (request === '@whiskeysockets/baileys') return { DisconnectReason: { timedOut: 408, loggedOut: 401 } }
  if (request === '@microsoft/signalr') {
    return { HubConnectionBuilder: Builder, LogLevel: { Warning: 3 }, HubConnectionState: { Connected: 'Connected', Disconnected: 'Disconnected' } }
  }
  return origLoad.call(this, request, ...rest)
}
process.env.LOG_LEVEL = 'silent'
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ConnectorSession } = require('./connectorSession') as typeof import('./connectorSession')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SentLedger } = require('./sentLedger') as typeof import('./sentLedger')

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

function newSession(dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-'))) {
  fs.mkdirSync(path.join(dataRoot, 's1'), { recursive: true })
  connection = new FakeConnection()
  was.length = 0
  linked = true
  const closed: string[] = []
  const session = new ConnectorSession('http://localhost/hubs/connector', dataRoot, { sessionId: 's1', agentId: 'a', connectorToken: 'tok' }, {
    onRegistered: () => undefined, onClosed: (id) => closed.push(id), onToken: () => undefined, onPendingToken: () => undefined,
  })
  return { session, dataRoot, closed, outboxDir: path.join(dataRoot, 's1', 'outbox') }
}
const message = (id: string) => ({ from: '1@s.whatsapp.net', text: 't', messageId: id })
const inbound = () => connection.calls('MessageInbound').map(([p]) => (p as { messageId: string }).messageId)

test('send_WhileWhatsAppReconnects_IsHeldAndSentInOrder', async () => {
  const { session } = newSession()
  await session.start()
  void connection.handlers.get('SendMessage')!({ to: '1', text: 'one', clientMessageId: 'c1' })
  void connection.handlers.get('SendMessage')!({ to: '1', text: 'two', clientMessageId: 'c2' })
  await tick()
  assert.deepEqual(was[0].sent, [])
  was[0].cb.onConnected('62')
  await tick()
  assert.deepEqual(was[0].sent, ['one', 'two'])
  assert.deepEqual(connection.calls('MessageSent').map((a) => a[1]), ['c1', 'c2'])
  assert.deepEqual(connection.calls('MessageFailed'), [])
  await session.stop()
})

test('send_Fails_IsReported', async () => {
  const { session } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  was[0].sendError = new Error('not on WhatsApp')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  assert.deepEqual(connection.calls('MessageFailed'), [['s1', 'c1', 'not on WhatsApp']])
  await session.stop()
})

test('send_Fails_OldMessengerWithoutMessageFailed_IsAskedOnce', async () => {
  const { session } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  was[0].sendError = new Error('boom')
  connection.answer = (method) => {
    if (method === 'MessageFailed') throw new Error("Failed to invoke 'MessageFailed' due to an error on the server. HubException: Method does not exist.")
    return undefined
  }
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'y', clientMessageId: 'c2' })
  assert.equal(connection.calls('MessageFailed').length, 1)
  await session.stop()
})

test('inbound_HubAway_KeptAndDeliveredAfterReRegistering', async () => {
  const { session, outboxDir } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  connection.reconnecting()
  was[0].cb.onMessage(message('m1'))
  was[0].cb.onMessage(message('m2'))
  await tick()
  assert.deepEqual(inbound(), [])
  assert.equal(fs.readdirSync(outboxDir).length, 2)
  await connection.reconnected()
  await tick()
  assert.deepEqual(inbound(), ['m1', 'm2'])
  assert.equal(fs.readdirSync(outboxDir).length, 0)
  await session.stop()
})

test('inbound_GroupParticipantCount_ForwardedAndNullWhenUnknown', async () => {
  const { session } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  was[0].cb.onMessage({ ...message('g1'), from: '1@g.us', isGroup: true, groupParticipantCount: 12 })
  was[0].cb.onMessage({ ...message('g2'), from: '1@g.us', isGroup: true })
  was[0].cb.onMessage(message('dm'))
  await tick()
  const counts = connection.calls('MessageInbound').map(([p]) => (p as { groupParticipantCount: unknown }).groupParticipantCount)
  assert.deepEqual(counts, [12, null, null])
  await session.stop()
})

test('shutdown_NeverLogsOut_KeepsUndeliveredInbound_NextRunDelivers', async () => {
  const { session, dataRoot, outboxDir, closed } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  connection.reconnecting()
  was[0].cb.onMessage(message('m1'))
  await session.shutdown()
  assert.equal(was[0].loggedOut, 0)
  assert.equal(was[0].stopped >= 1, true)
  assert.deepEqual(closed, [])
  assert.equal(fs.readdirSync(outboxDir).length, 1)

  const next = newSession(dataRoot)
  await next.session.start()
  await tick()
  assert.deepEqual(inbound(), ['m1'])
  await next.session.stop()
})

test('revoke_HubDown_WhatsAppNeverStarted_False_NotLoggedOut', async () => {
  const { session } = newSession()
  connection.start = async () => { throw new Error('ECONNREFUSED') }
  await session.start()
  // Not a 15 s wait in the test.
  const answer = session.revoke()
  await tick()
  ;(session as any).waGate.dispose()
  assert.equal(await answer, false)
  assert.equal(was.length, 0)
  await session.stop()
})

test('revoke_WhileWhatsAppComesUp_WaitsAndLogsOut', async () => {
  const { session } = newSession()
  await session.start()
  const answer = session.revoke()
  await tick()
  assert.equal(was[0].loggedOut, 0)
  was[0].cb.onConnected('62')
  assert.equal(await answer, true)
  assert.equal(was[0].loggedOut, 1)
})

test('revoke_UnscannedPairing_DoesNotWait', async () => {
  const { session } = newSession()
  await session.start()
  linked = false
  assert.equal(await session.revoke(), true)
})

test('LogoutPush_SessionStoppedMeanwhile_WipesNothing', async () => {
  const { session, closed } = newSession()
  await session.start()
  const pushed = connection.handlers.get('Logout')!()
  await tick()
  await session.stop()
  await pushed
  assert.deepEqual(closed, [])
  assert.equal(was[0].loggedOut, 0)
})

test('LogoutPush_WhileWhatsAppComesUp_LogsOutOnceItIsUp', async () => {
  const { session, closed } = newSession()
  await session.start()
  const pushed = connection.handlers.get('Logout')!()
  await tick()
  assert.deepEqual(closed, [])
  was[0].cb.onConnected('62')
  await pushed
  assert.equal(was[0].loggedOut, 1)
  assert.deepEqual(closed, ['s1'])
})

test('send_PushedAgain_WithTheSameId_GoesToWhatsAppOnce_AndIsReportedAgain', async () => {
  // Messenger-BE pushes a message again when it cannot tell whether the first push arrived.
  const { session } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  const first = connection.handlers.get('SendMessage')!({ to: '1', text: 'once', clientMessageId: 'c1' })
  const again = connection.handlers.get('SendMessage')!({ to: '1', text: 'once', clientMessageId: 'c1' })
  await Promise.all([first, again])
  await connection.handlers.get('SendImageMessage')!({ to: '1', imageUrl: 'https://x/p.png', clientMessageId: 'c2' })
  await connection.handlers.get('SendImageMessage')!({ to: '1', imageUrl: 'https://x/p.png', clientMessageId: 'c2' })
  await connection.handlers.get('SendAudioMessage')!({ to: '1', audioBase64: 'AAAA', clientMessageId: 'c3' })
  await connection.handlers.get('SendAudioMessage')!({ to: '1', audioBase64: 'AAAA', clientMessageId: 'c3' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'other', clientMessageId: 'c4' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'no id' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'no id' })

  assert.deepEqual(was[0].sent, ['once', 'image', 'audio', 'other', 'no id', 'no id'])
  assert.deepEqual(connection.calls('MessageSent').map((a) => a[1]), ['c1', 'c1', 'c2', 'c2', 'c4'])
  await session.stop()
})

test('send_PushedAgainAfterARestart_WithTheSameId_GoesToWhatsAppOnce_AndIsReportedWithTheFirstId', async () => {
  // Messenger-BE re-pushes a held message for up to 45 s; the connector may have restarted in between.
  const { session, dataRoot } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'once', clientMessageId: 'c1' })
  await connection.handlers.get('SendImageMessage')!({ to: '1', imageUrl: 'https://x/p.png', clientMessageId: 'c2' })
  await connection.handlers.get('SendAudioMessage')!({ to: '1', audioBase64: 'AAAA', clientMessageId: 'c3' })
  await session.shutdown()

  const next = newSession(dataRoot)
  await next.session.start()
  was[0].cb.onConnected('62')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'once', clientMessageId: 'c1' })
  await connection.handlers.get('SendImageMessage')!({ to: '1', imageUrl: 'https://x/p.png', clientMessageId: 'c2' })
  await connection.handlers.get('SendAudioMessage')!({ to: '1', audioBase64: 'AAAA', clientMessageId: 'c3' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'new', clientMessageId: 'c4' })

  assert.deepEqual(was[0].sent, ['new'])
  assert.deepEqual(connection.calls('MessageSent'), [['s1', 'c1', 'wa-once'], ['s1', 'c2', 'wa-image'], ['s1', 'c4', 'wa-new']])
  await next.session.stop()
})

test('send_FailedBeforeARestart_IsTriedAfterIt', async () => {
  const { session, dataRoot } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  was[0].sendError = new Error('not on WhatsApp')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await session.shutdown()

  const next = newSession(dataRoot)
  await next.session.start()
  was[0].cb.onConnected('62')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  assert.deepEqual(was[0].sent, ['x'])
  await next.session.stop()
})

test('send_SessionWipedMeanwhile_DirectoryNotRecreated', async () => {
  const { session, dataRoot } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  fs.rmSync(path.join(dataRoot, 's1'), { recursive: true, force: true })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  assert.deepEqual(was[0].sent, ['x'])
  assert.equal(fs.existsSync(path.join(dataRoot, 's1')), false)
  await session.stop()
})

test('send_FailedFirst_ASecondPushWithTheSameIdIsTried', async () => {
  const { session } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  was[0].sendError = new Error('not on WhatsApp')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  was[0].sendError = undefined
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  assert.deepEqual(was[0].sent, ['x'])
  await session.stop()
})

test('send_WaitingForWhatsAppWhenTheProcessStops_NotReportedFailed_SentByTheNextRunFirst', async () => {
  const { session, dataRoot } = newSession()
  await session.start()
  const waiting = connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await tick()
  await session.shutdown()
  await waiting
  assert.deepEqual(was[0].sent, [])
  assert.deepEqual(connection.calls('MessageFailed'), [])

  const next = newSession(dataRoot)
  await next.session.start()
  void connection.handlers.get('SendMessage')!({ to: '1', text: 'y', clientMessageId: 'c2' })
  // Messenger-BE may push it again as well: still once.
  void connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await tick()
  was[0].cb.onConnected('62')
  await tick()
  assert.deepEqual(was[0].sent, ['x', 'y'])
  assert.deepEqual(connection.calls('MessageSent').map((a) => a[1]), ['c1', 'c1', 'c2'])
  await next.session.stop()
})

test('send_PushedWhileTheProcessStops_SentByTheNextRun', async () => {
  const { session, dataRoot } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  const stopping = session.shutdown()
  const pushed = connection.handlers.get('SendImageMessage')!({ to: '1', imageUrl: 'https://x/p.png', clientMessageId: 'c1' })
  await stopping
  await pushed
  assert.deepEqual(was[0].sent, [])
  assert.deepEqual(connection.calls('MessageFailed'), [])

  const next = newSession(dataRoot)
  await next.session.start()
  was[0].cb.onConnected('62')
  await tick()
  assert.deepEqual(was[0].sent, ['image'])
  assert.deepEqual(connection.calls('MessageSent'), [['s1', 'c1', 'wa-image']])
  await next.session.stop()
})

test('send_InFlightToWhatsAppWhenTheProcessStops_FinishesBeforeTheSocketCloses_NotSentAgain', async () => {
  const { session, dataRoot } = newSession()
  await session.start()
  was[0].cb.onConnected('62')
  let release!: () => void
  was[0].sendGate = new Promise((resolve) => { release = resolve })
  const sending = connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await tick()
  const stopping = session.shutdown()
  await tick()
  release()
  await stopping
  await sending
  assert.deepEqual(was[0].events.slice(0, 2), ['sent x', 'stopped'])

  const next = newSession(dataRoot)
  await next.session.start()
  was[0].cb.onConnected('62')
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'x', clientMessageId: 'c1' })
  await tick()
  assert.deepEqual(was[0].sent, [])
  await next.session.stop()
})

test('send_LeftByAnEarlierRun_TooOld_ReportedFailed_NotSent', async () => {
  const { dataRoot } = newSession()
  const ledger = new SentLedger({ sessionDir: path.join(dataRoot, 's1'), log: { info() {}, warn() {}, error() {} }, now: () => Date.now() - 6 * 60_000 })
  ledger.begin('c1', { kind: 'text', to: '1', text: 'old' })

  const next = newSession(dataRoot)
  await next.session.start()
  was[0].cb.onConnected('62')
  await tick()
  assert.deepEqual(was[0].sent, [])
  assert.deepEqual(connection.calls('MessageFailed').map((a) => a[1]), ['c1'])
  // Forgotten: Messenger-BE may still push it on purpose.
  await connection.handlers.get('SendMessage')!({ to: '1', text: 'old', clientMessageId: 'c1' })
  assert.deepEqual(was[0].sent, ['old'])
  await next.session.stop()
})
