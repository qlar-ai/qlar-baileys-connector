import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import Module from 'module'

// Loading the real ConnectorSession pulls in Baileys, whose ESM-only deps don't resolve under tsx.
// These tests never start a session, so stub the two modules that drag it in.
// The stub records each session it is asked to create, so the token flow can be checked without Baileys.
type FakeHandlers = {
  onRegistered: (m: unknown) => void
  onClosed: (id: string) => void
  onToken: (id: string, t: string) => void
  onPendingToken: (id: string, t: string) => void
}
type FakeOpts = { code?: string; sessionId?: string; agentId?: string; connectorToken?: string; pendingConnectorToken?: string; hosted?: boolean }
const created: FakeSession[] = []
// Holds every start() until resolved, to look at a restore halfway.
let startGate: Promise<void> | undefined
class FakeSession {
  constructor(public hubUrl: string, public dataRoot: string, public opts: FakeOpts, public handlers: FakeHandlers) {
    created.push(this)
  }
  stopped = false
  async start(): Promise<void> {
    await startGate
    // A restored session whose id starts with 'fail-' fails to start with a transient (non-account) error.
    if (this.opts.sessionId?.startsWith('fail-')) throw new Error('hub unreachable')
  }
  async stop(): Promise<void> { this.stopped = true }
  revoked = 0
  shutdowns = 0
  async revoke(): Promise<boolean> {
    this.revoked++
    return !this.opts.sessionId?.startsWith('comingup-')
  }
  async shutdown(): Promise<void> { this.shutdowns++ }
  getConnectorToken(): string | undefined { return this.opts.connectorToken }
}
const origLoad = (Module as any)._load
;(Module as any)._load = function (request: string, ...rest: unknown[]) {
  if (request === './connectorSession') return { ConnectorSession: FakeSession }
  if (request === './waSession') return { isLinked: () => true }
  return origLoad.call(this, request, ...rest)
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SessionManager } = require('./sessionManager') as typeof import('./sessionManager')

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-'))
  const dataRoot = path.join(base, 'data')
  fs.mkdirSync(dataRoot)
  fs.writeFileSync(path.join(base, 'keep.txt'), 'x')
  const tenant = path.join(dataRoot, 'real-id')
  fs.mkdirSync(tenant)
  fs.writeFileSync(path.join(tenant, 'meta.json'), '{}')
  return { base, dataRoot, tenant, manager: new SessionManager('http://localhost/hub', dataRoot) }
}

for (const [name, id] of [['DotDot', '..'], ['Empty', ''], ['TraversalToFile', '../keep.txt']] as const) {
  test(`stop_${name}_LeavesDataRootAndSiblingsIntact`, async () => {
    const s = setup()
    await s.manager.stop(id)
    assert.ok(fs.existsSync(path.join(s.base, 'keep.txt')))
    assert.ok(fs.existsSync(s.tenant))
    assert.ok(fs.existsSync(s.dataRoot))
  })
}
test('stop_RealId_RemovesTenantDir', async () => {
  const s = setup()
  await s.manager.stop('real-id')
  assert.ok(!fs.existsSync(s.tenant))
  assert.ok(fs.existsSync(path.join(s.base, 'keep.txt')))
})

function setupWithMeta(meta: Record<string, unknown>) {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-tok-'))
  const dir = path.join(dataRoot, String(meta.sessionId))
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta))
  created.length = 0
  return { dataRoot, dir, manager: new SessionManager('http://localhost/hub', dataRoot) }
}

test('restore_MetaWithoutToken_StillRestores_NoTokenPassed', async () => {
  const s = setupWithMeta({ sessionId: 'old-1', agentId: 'agent-1', hubUrl: 'http://localhost/hub' })
  await s.manager.restore()
  assert.equal(created.length, 1)
  assert.equal(created[0].opts.sessionId, 'old-1')
  assert.equal(created[0].opts.connectorToken, undefined)
  assert.equal(s.manager.count(), 1)
  assert.equal(s.manager.tokenFor('old-1'), undefined)
  assert.equal(s.manager.isLive('old-1'), true)
  assert.equal(s.manager.isLive('unknown'), false)
})

test('restore_MetaWithToken_PassesTokenToSession_TokenForReturnsIt', async () => {
  const s = setupWithMeta({ sessionId: 'new-1', agentId: 'agent-1', hubUrl: 'http://localhost/hub', connectorToken: 'tok-A' })
  await s.manager.restore()
  assert.equal(created[0].opts.connectorToken, 'tok-A')
  assert.equal(s.manager.tokenFor('new-1'), 'tok-A')
  assert.equal(s.manager.tokenFor('unknown'), undefined)
})

test('onToken_MergesTokenIntoMetaJson_KeepsOtherFields', async () => {
  const s = setupWithMeta({ sessionId: 'old-2', agentId: 'agent-2', hubUrl: 'http://localhost/hub' })
  await s.manager.restore()
  created[0].handlers.onToken('old-2', 'fresh-token')
  const meta = JSON.parse(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf-8'))
  assert.deepEqual(meta, { sessionId: 'old-2', agentId: 'agent-2', hubUrl: 'http://localhost/hub', connectorToken: 'fresh-token' })
})

test('onToken_UnsafeSessionId_WritesNothingOutsideDataRoot', async () => {
  const s = setupWithMeta({ sessionId: 'old-3', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  created[0].handlers.onToken('..', 'evil')
  assert.ok(!fs.existsSync(path.join(path.dirname(s.dataRoot), 'meta.json')))
})

test('register_PairResultWithNullToken_WritesMetaWithoutCrashing', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pair-'))
  created.length = 0
  const manager = new SessionManager('http://localhost/hub', dataRoot)
  await manager.startFromCode('CODE1')
  created[0].handlers.onRegistered({ sessionId: 'paired-1', agentId: 'a', hubUrl: 'h', connectorToken: undefined })
  const meta = JSON.parse(fs.readFileSync(path.join(dataRoot, 'paired-1', 'meta.json'), 'utf-8'))
  assert.deepEqual(meta, { sessionId: 'paired-1', agentId: 'a', hubUrl: 'h' })
})

test('persistPendingToken_MergesIntoMetaJson_KeepsOtherFields_TokenForIgnoresIt', async () => {
  const s = setupWithMeta({ sessionId: 'old-4', agentId: 'agent-4', hubUrl: 'h' })
  await s.manager.restore()
  created[0].handlers.onPendingToken('old-4', 'pending-tok')
  const meta = JSON.parse(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf-8'))
  assert.deepEqual(meta, { sessionId: 'old-4', agentId: 'agent-4', hubUrl: 'h', pendingConnectorToken: 'pending-tok' })
  assert.equal(s.manager.tokenFor('old-4'), undefined)
})

test('restore_MetaWithPendingOnly_PassesPending_TokenForUndefined', async () => {
  const s = setupWithMeta({ sessionId: 'old-5', agentId: 'a', hubUrl: 'h', pendingConnectorToken: 'pending-tok' })
  await s.manager.restore()
  assert.equal(created[0].opts.pendingConnectorToken, 'pending-tok')
  assert.equal(created[0].opts.connectorToken, undefined)
  assert.equal(s.manager.tokenFor('old-5'), undefined)
})

test('onToken_PromotesAndClearsPending', async () => {
  const s = setupWithMeta({ sessionId: 'old-6', agentId: 'a', hubUrl: 'h', pendingConnectorToken: 'pending-tok' })
  await s.manager.restore()
  created[0].handlers.onToken('old-6', 'pending-tok')
  const meta = JSON.parse(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf-8'))
  assert.deepEqual(meta, { sessionId: 'old-6', agentId: 'a', hubUrl: 'h', connectorToken: 'pending-tok' })
})

test('restore_StartFailsTransiently_StopsSession_KeepsDir', async () => {
  const s = setupWithMeta({ sessionId: 'fail-1', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  assert.equal(created[0].stopped, true)
  assert.equal(s.manager.isLive('fail-1'), false)
  assert.ok(fs.existsSync(s.dir))
})

test('register_UnsafeSessionIdFromPair_Throws_WritesNothing', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-unsafe-'))
  const dataRoot = path.join(base, 'data')
  created.length = 0
  const manager = new SessionManager('http://localhost/hub', dataRoot)
  await manager.startFromCode('CODE2')
  for (const id of ['..', '', '../x', 'a/b']) {
    assert.throws(() => created[0].handlers.onRegistered({ sessionId: id, agentId: 'a', hubUrl: 'h' }), /unsafe session id/i)
  }
  assert.ok(!fs.existsSync(path.join(base, 'meta.json')))
  assert.ok(!fs.existsSync(path.join(dataRoot, 'meta.json')))
  assert.equal(manager.count(), 0)
})

test('restore_SessionStillRetryingHub_StaysOnceInMap_CountedAndDeletable', async () => {
  // start() resolves while the real session keeps retrying the hub in the background.
  const s = setupWithMeta({ sessionId: 'retrying-1', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  await s.manager.restore() // idempotent: no second session for the same id
  assert.equal(created.length, 1)
  assert.equal(s.manager.count(), 1)
  assert.equal(s.manager.isLive('retrying-1'), true)
  await s.manager.stop('retrying-1')
  assert.equal(s.manager.count(), 0)
  assert.ok(!fs.existsSync(s.dir))
})

test('waitUntilLive_DuringRestore_BringsTheSessionUpAheadOfItsTurn_OnlyOnce', async () => {
  const s = setupWithMeta({ sessionId: 'a-first', agentId: 'a', hubUrl: 'h' })
  const second = path.join(s.dataRoot, 'b-second')
  fs.mkdirSync(second)
  fs.writeFileSync(path.join(second, 'meta.json'), JSON.stringify({ sessionId: 'b-second', agentId: 'a', hubUrl: 'h' }))
  let open!: () => void
  startGate = new Promise((resolve) => { open = resolve })
  try {
    const restore = s.manager.restore() // stuck on a-first
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(s.manager.isLive('b-second'), false)
    assert.equal(s.manager.isStored('b-second'), true)
    assert.equal(s.manager.isRestored(), false)

    assert.equal(await s.manager.waitUntilLive('b-second', 50), true)
    open()
    await restore
  } finally {
    startGate = undefined
  }
  assert.equal(created.filter((c) => c.opts.sessionId === 'b-second').length, 1)
  assert.equal(s.manager.isRestored(), true)
})

test('waitUntilLive_AfterRestore_NotStoredOrNotRestorable_False', async () => {
  const s = setupWithMeta({ sessionId: 'fail-9', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  assert.equal(await s.manager.waitUntilLive('fail-9', 50), false)
  assert.equal(await s.manager.waitUntilLive('never-here', 50), false)
  assert.equal(s.manager.isStored('never-here'), false)
})

test('stop_SessionStillComingUp_False_NothingWiped', async () => {
  const s = setupWithMeta({ sessionId: 'comingup-1', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  assert.equal(await s.manager.stop('comingup-1'), false)
  assert.equal(s.manager.isLive('comingup-1'), true)
  assert.ok(fs.existsSync(s.dir))
})

test('shutdown_StopsEverySession_RevokesNone_WipesNothing', async () => {
  const s = setupWithMeta({ sessionId: 'up-1', agentId: 'a', hubUrl: 'h' })
  await s.manager.restore()
  await s.manager.shutdown()
  assert.equal(created[0].shutdowns, 1)
  assert.equal(created[0].revoked, 0)
  assert.ok(fs.existsSync(path.join(s.dir, 'meta.json')))
})

test('restore_LockFileInDataRoot_IsLeftAlone', async () => {
  const s = setupWithMeta({ sessionId: 'lk-1', agentId: 'a', hubUrl: 'h' })
  fs.writeFileSync(path.join(s.dataRoot, '.connector.lock'), '{}')
  await s.manager.restore()
  assert.equal(s.manager.count(), 1)
  assert.ok(fs.existsSync(path.join(s.dataRoot, '.connector.lock')))
})

// A session only declares itself hosted (idle sweep, "public server" label) when its manager says so.
test('startFromCode_DefaultManager_SessionIsHosted', async () => {
  const s = setupWithMeta({ sessionId: 'h-1', agentId: 'a', hubUrl: 'h' })
  created.length = 0
  await s.manager.startFromCode('CODE')
  assert.equal(created[0].opts.hosted, true)
})
test('startFromCode_SelfHostedManager_SessionIsNotHosted', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-self-'))
  created.length = 0
  await new SessionManager('http://localhost/hub', dataRoot, false).startFromCode('CODE')
  assert.equal(created[0].opts.hosted, false)
})
test('restore_SelfHostedManager_RestoredSessionIsNotHosted', async () => {
  const s = setupWithMeta({ sessionId: 'self-1', agentId: 'a', hubUrl: 'h' })
  const manager = new SessionManager('http://localhost/hub', s.dataRoot, false)
  created.length = 0
  await manager.restore()
  assert.equal(created[0].opts.hosted, false)
})

// State at rest: token fields and auth files are encrypted when a state key is configured.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { loadStateKeyring } = require('./stateCrypto') as typeof import('./stateCrypto')
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { readMeta } = require('./sessionState') as typeof import('./sessionState')
const stateKey = () => require('crypto').randomBytes(32).toString('base64') as string

function rawMeta(dir: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf-8'))
}

test('restore_WithStateKey_EncryptsLegacyTokensAndAuthFiles_SessionGetsPlaintextToken', async () => {
  const s = setupWithMeta({ sessionId: 'enc-1', agentId: 'a', hubUrl: 'h', connectorToken: 'tok-legacy' })
  fs.mkdirSync(path.join(s.dir, 'wa_session'))
  fs.writeFileSync(path.join(s.dir, 'wa_session', 'creds.json'), '{"me":{"id":"1@s.whatsapp.net"}}')
  const keyring = loadStateKeyring({ CONNECTOR_STATE_KEY: stateKey() })
  const manager = new SessionManager('http://localhost/hub', s.dataRoot, true, keyring)

  await manager.restore()

  assert.equal(created[0].opts.connectorToken, 'tok-legacy')
  assert.match(rawMeta(s.dir).connectorToken, /^qlarenc1:dek:/)
  assert.match(fs.readFileSync(path.join(s.dir, 'wa_session', 'creds.json'), 'utf-8'), /^qlarenc1:dek:/)
})

test('restore_WrongStateKey_SessionSkipped_FilesKept_NotWiped', async () => {
  const s = setupWithMeta({ sessionId: 'enc-2', agentId: 'a', hubUrl: 'h', connectorToken: 'tok-2' })
  await new SessionManager('http://localhost/hub', s.dataRoot, true, loadStateKeyring({ CONNECTOR_STATE_KEY: stateKey() })).restore()
  const before = fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf-8')
  created.length = 0

  const other = new SessionManager('http://localhost/hub', s.dataRoot, true, loadStateKeyring({ CONNECTOR_STATE_KEY: stateKey() }))
  await other.restore()
  const noKey = new SessionManager('http://localhost/hub', s.dataRoot, true, loadStateKeyring({}))
  await noKey.restore()

  assert.equal(created.length, 0)
  assert.equal(other.count() + noKey.count(), 0)
  assert.equal(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf-8'), before)
  assert.ok(fs.existsSync(path.join(s.dir, 'state.key')))
})

test('onToken_onPendingToken_WithStateKey_PersistEncrypted', async () => {
  const s = setupWithMeta({ sessionId: 'enc-3', agentId: 'a', hubUrl: 'h' })
  const keyring = loadStateKeyring({ CONNECTOR_STATE_KEY: stateKey() })
  await new SessionManager('http://localhost/hub', s.dataRoot, true, keyring).restore()
  created[0].handlers.onPendingToken('enc-3', 'tok-pend')
  assert.match(rawMeta(s.dir).pendingConnectorToken, /^qlarenc1:dek:/)
  created[0].handlers.onToken('enc-3', 'tok-final')
  const raw = rawMeta(s.dir)
  assert.match(raw.connectorToken, /^qlarenc1:dek:/)
  assert.equal(raw.pendingConnectorToken, undefined)
  assert.equal(raw.agentId, 'a')
  assert.equal(readMeta(s.dir, keyring).connectorToken, 'tok-final')
})

test('register_WithStateKey_WritesEncryptedTokens', async () => {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-pair-enc-'))
  created.length = 0
  const keyring = loadStateKeyring({ CONNECTOR_STATE_KEY: stateKey() })
  const manager = new SessionManager('http://localhost/hub', dataRoot, true, keyring)
  await manager.startFromCode('CODE1')
  created[0].handlers.onRegistered({ sessionId: 'paired-enc', agentId: 'a', hubUrl: 'h', connectorToken: 'tok-p' })
  const dir = path.join(dataRoot, 'paired-enc')
  assert.match(rawMeta(dir).connectorToken, /^qlarenc1:dek:/)
  assert.equal(readMeta(dir, keyring).connectorToken, 'tok-p')
})

test('restore_DecryptMode_TokensBackToPlaintext', async () => {
  const key = stateKey()
  const s = setupWithMeta({ sessionId: 'enc-4', agentId: 'a', hubUrl: 'h', connectorToken: 'tok-4' })
  await new SessionManager('http://localhost/hub', s.dataRoot, true, loadStateKeyring({ CONNECTOR_STATE_KEY: key })).restore()
  assert.match(rawMeta(s.dir).connectorToken, /^qlarenc1:/)
  created.length = 0
  const decrypt = new SessionManager('http://localhost/hub', s.dataRoot, true, loadStateKeyring({ CONNECTOR_STATE_KEY: key, CONNECTOR_STATE_MODE: 'decrypt' }))
  await decrypt.restore()
  assert.equal(rawMeta(s.dir).connectorToken, 'tok-4')
  assert.equal(created[0].opts.connectorToken, 'tok-4')
  assert.ok(!fs.existsSync(path.join(s.dir, 'state.key')))
})

test('restore_DecryptMode_WaitingInboundMessagesAreConvertedToo', async () => {
  const key = stateKey()
  const s = setupWithMeta({ sessionId: 'enc-out', agentId: 'a', hubUrl: 'h', connectorToken: 'tok' })
  const encrypt = loadStateKeyring({ CONNECTOR_STATE_KEY: key })
  await new SessionManager('http://localhost/hub', s.dataRoot, true, encrypt).restore()
  const { SessionStateCipher } = require('./sessionState') as typeof import('./sessionState')
  const file = path.join(s.dir, 'outbox', '1.json')
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(file, SessionStateCipher.forSession(s.dir, encrypt).encodeFile('outbox/1.json', '{"hello":1}'))
  assert.match(fs.readFileSync(file, 'utf-8'), /^qlarenc1:/)

  const decrypt = loadStateKeyring({ CONNECTOR_STATE_KEY: key, CONNECTOR_STATE_MODE: 'decrypt' })
  await new SessionManager('http://localhost/hub', s.dataRoot, true, decrypt).restore()

  assert.equal(fs.readFileSync(file, 'utf-8'), '{"hello":1}')
  assert.ok(!fs.existsSync(path.join(s.dir, 'state.key')))
})
