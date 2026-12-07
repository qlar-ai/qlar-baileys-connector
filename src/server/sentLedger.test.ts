import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { SentLedger } from './sentLedger'
import { prepareSessionState, SessionStateCipher } from './sessionState'
import { loadStateKeyring, StateKeyring } from './stateCrypto'

function setup(keyring: StateKeyring = loadStateKeyring({})) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sent-'))
  const sessionDir = path.join(root, 's1')
  fs.mkdirSync(sessionDir)
  const errors: string[] = []
  const clock = { now: 1_000_000 }
  const make = (overrides: Partial<ConstructorParameters<typeof SentLedger>[0]> = {}) => {
    const ledger = new SentLedger({
      sessionDir,
      log: { info() {}, warn() {}, error: (_obj, msg) => errors.push(msg) },
      cipher: () => SessionStateCipher.forSession(sessionDir, keyring),
      now: () => clock.now,
      ...overrides,
    })
    ledger.load()
    return ledger
  }
  const dir = path.join(sessionDir, 'sent')
  return { root, sessionDir, dir, errors, clock, make, files: () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) }
}

test('recorded_IsKnownToTheNextRun', () => {
  const s = setup()
  s.make().record('c1', 'wa-1')
  s.make().record('c2', '')
  const next = s.make()
  assert.equal(next.get('c1'), 'wa-1')
  assert.equal(next.get('c2'), '')
  assert.equal(next.get('c3'), undefined)
})

test('fileName_NeverTheIdItself', () => {
  const s = setup()
  s.make().record('../../escape', 'wa-1')
  assert.equal(s.files().length, 1)
  assert.match(s.files()[0], /^\d{15}-[0-9a-f]{32}\.json$/)
  assert.equal(s.make().get('../../escape'), 'wa-1')
})

test('full_OldestGoesFirst_OnDiskToo', () => {
  const s = setup()
  const ledger = s.make({ maxItems: 2 })
  for (const id of ['c1', 'c2', 'c3']) {
    s.clock.now++
    ledger.record(id, `wa-${id}`)
  }
  assert.equal(ledger.get('c1'), undefined)
  assert.equal(s.files().length, 2)
  const next = s.make({ maxItems: 2 })
  assert.deepEqual([next.get('c1'), next.get('c2'), next.get('c3')], [undefined, 'wa-c2', 'wa-c3'])
})

test('tooOld_Forgotten_AndRemovedFromDisk', () => {
  const s = setup()
  s.make({ maxAgeMs: 1_000 }).record('c1', 'wa-1')
  s.clock.now += 1_001
  const next = s.make({ maxAgeMs: 1_000 })
  assert.equal(next.get('c1'), undefined)
  assert.deepEqual(s.files(), [])
})

test('recordThatDoesNotOpen_LeftUntouched_OthersStillRead', () => {
  const s = setup()
  s.make().record('c1', 'wa-1')
  fs.writeFileSync(path.join(s.dir, '000000000000001-ffffffffffffffffffffffffffffffff.json'), 'not json')
  const next = s.make()
  assert.equal(next.get('c1'), 'wa-1')
  assert.equal(s.files().length, 2)
  assert.equal(s.errors.length, 1)
})

test('recordUnderAnotherName_NotTrusted', () => {
  const s = setup()
  s.make().record('c1', 'wa-1')
  const [name] = s.files()
  fs.renameSync(path.join(s.dir, name), path.join(s.dir, name.replace(/-[0-9a-f]{32}/, '-' + 'a'.repeat(32))))
  assert.equal(s.make().get('c1'), undefined)
})

test('sessionWiped_DirectoryNotRecreated_RememberedInMemory', () => {
  const s = setup(loadStateKeyring({ CONNECTOR_STATE_KEY: crypto.randomBytes(32).toString('base64') }))
  const ledger = s.make()
  fs.rmSync(s.sessionDir, { recursive: true, force: true })
  ledger.record('c1', 'wa-1')
  assert.equal(ledger.get('c1'), 'wa-1')
  assert.equal(fs.existsSync(s.sessionDir), false)
})

test('encrypted_SealedAtRest_ConvertedByPrepareBothWays', async () => {
  const key = crypto.randomBytes(32).toString('base64')
  const encrypt = loadStateKeyring({ CONNECTOR_STATE_KEY: key })
  const s = setup(encrypt)
  s.make().record('out-1-abc', 'wa-secret-id')
  const [name] = s.files()
  assert.match(fs.readFileSync(path.join(s.dir, name), 'utf-8'), /^qlarenc1:dek:/)
  assert.equal(s.make().get('out-1-abc'), 'wa-secret-id')

  const decrypt = loadStateKeyring({ CONNECTOR_STATE_KEY: key, CONNECTOR_STATE_MODE: 'decrypt' })
  assert.deepEqual(await prepareSessionState(s.sessionDir, decrypt), { ok: true, converted: 1, failed: 0 })
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dir, name), 'utf-8')), { id: 'out-1-abc', state: 'sent', waMessageId: 'wa-secret-id', at: s.clock.now })

  assert.deepEqual(await prepareSessionState(s.sessionDir, encrypt), { ok: true, converted: 1, failed: 0 })
  assert.match(fs.readFileSync(path.join(s.dir, name), 'utf-8'), /^qlarenc1:dek:/)
})

test('copiedIntoAnotherSession_DoesNotOpen', () => {
  const keyring = loadStateKeyring({ CONNECTOR_STATE_KEY: crypto.randomBytes(32).toString('base64') })
  const a = setup(keyring)
  a.make().record('c1', 'wa-1')
  const b = setup(keyring)
  fs.mkdirSync(b.dir)
  b.make() // creates b's own data key
  for (const name of a.files()) fs.copyFileSync(path.join(a.dir, name), path.join(b.dir, name))
  assert.equal(b.make().get('c1'), undefined)
  assert.equal(b.errors.length, 1)
})

test('recordThatDoesNotOpen_RemovedOnceTooOld', () => {
  const s = setup()
  fs.mkdirSync(s.dir)
  fs.writeFileSync(path.join(s.dir, `${String(s.clock.now).padStart(15, '0')}-${'f'.repeat(32)}.json`), 'qlarenc1:dek:sealed-with-a-key-that-is-gone')
  s.make({ maxAgeMs: 1_000 })
  assert.equal(s.files().length, 1)
  s.clock.now += 1_001
  s.make({ maxAgeMs: 1_000 })
  assert.deepEqual(s.files(), [])
})

test('afterADowngradeRemovedTheKey_SessionStillStarts', async () => {
  // 1.3.0 in decrypt mode does not know sent/: it removes state.key and leaves these sealed.
  const key = crypto.randomBytes(32).toString('base64')
  const s = setup(loadStateKeyring({ CONNECTOR_STATE_KEY: key }))
  s.make().record('c1', 'wa-1')
  fs.rmSync(path.join(s.sessionDir, 'state.key'))

  const result = await prepareSessionState(s.sessionDir, loadStateKeyring({}))
  assert.equal(result.ok, true)
  assert.equal(s.files().length, 1)
})

test('pending_KnownToTheNextRunInOrder_NotCountedAsSent', () => {
  const s = setup()
  const ledger = s.make()
  ledger.begin('c1', { kind: 'text', to: '1', text: 'a', quotedMessageId: 'q' })
  s.clock.now++
  ledger.begin('c2', { kind: 'image', to: '1', imageUrl: 'https://x/p.png', caption: '' })
  assert.equal(ledger.get('c1'), undefined)
  const next = s.make()
  assert.deepEqual(next.pending().map((p) => [p.clientMessageId, p.push.kind]), [['c1', 'text'], ['c2', 'image']])
  assert.deepEqual(next.pending()[0].push, { kind: 'text', to: '1', text: 'a', quotedMessageId: 'q' })
})

test('pending_ThenSent_SameFile_NoMessageLeftOnDisk', () => {
  const s = setup()
  const ledger = s.make()
  ledger.begin('c1', { kind: 'text', to: '1', text: 'secret words' })
  const [name] = s.files()
  s.clock.now += 10
  ledger.record('c1', 'wa-1')
  assert.deepEqual(s.files(), [name])
  assert.doesNotMatch(fs.readFileSync(path.join(s.dir, name), 'utf-8'), /secret words/)
  const next = s.make()
  assert.deepEqual(next.pending(), [])
  assert.equal(next.get('c1'), 'wa-1')
})

test('pending_Forgotten_GoneFromDisk', () => {
  const s = setup()
  const ledger = s.make()
  ledger.begin('c1', { kind: 'text', to: '1', text: 'a' })
  ledger.forget('c1')
  assert.deepEqual(s.files(), [])
  assert.deepEqual(s.make().pending(), [])
})

test('full_PendingKeptWhileSentOnesGo', () => {
  const s = setup()
  const ledger = s.make({ maxItems: 2 })
  ledger.begin('p', { kind: 'text', to: '1', text: 'a' })
  for (const id of ['c1', 'c2', 'c3']) {
    s.clock.now++
    ledger.record(id, `wa-${id}`)
  }
  assert.deepEqual(ledger.pending().map((p) => p.clientMessageId), ['p'])
  assert.deepEqual([ledger.get('c1'), ledger.get('c2'), ledger.get('c3')], [undefined, undefined, 'wa-c3'])
})

test('pendingWithoutAMessage_NotTrusted', () => {
  const s = setup()
  const ledger = s.make()
  ledger.begin('c1', { kind: 'text', to: '1', text: 'a' })
  const [name] = s.files()
  const stored = JSON.parse(fs.readFileSync(path.join(s.dir, name), 'utf-8'))
  fs.writeFileSync(path.join(s.dir, name), JSON.stringify({ ...stored, push: { kind: 'video', to: '1' } }))
  assert.deepEqual(s.make().pending(), [])
  assert.equal(s.errors.length, 1)
})
