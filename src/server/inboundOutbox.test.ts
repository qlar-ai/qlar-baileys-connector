import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as crypto from 'crypto'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { HubGate } from './hubGate'
import { InboundOutbox, OutboxMethod } from './inboundOutbox'
import { SessionStateCipher } from './sessionState'
import { loadStateKeyring } from './stateCrypto'

const log = { info() {}, warn() {}, error() {} }
const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms))

function setup(overrides: Partial<ConstructorParameters<typeof InboundOutbox>[0]> = {}) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'outbox-'))
  const gate = new HubGate()
  const delivered: unknown[] = []
  const state = { fail: undefined as Error | undefined, connected: true, calls: 0 }
  const make = () =>
    new InboundOutbox({
      sessionDir,
      gate,
      deliver: async (_method: OutboxMethod, payload: unknown) => {
        state.calls++
        if (state.fail) throw state.fail
        delivered.push(payload)
      },
      isConnected: () => state.connected,
      log,
      cipher: () => SessionStateCipher.forSession(sessionDir, loadStateKeyring({})),
      retryDelaysMs: [5, 5, 5],
      ...overrides,
    })
  const dir = path.join(sessionDir, 'outbox')
  return { sessionDir, dir, gate, delivered, state, make, files: () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []) }
}

test('hubUp_SentInTheSameTick_NothingOnDisk', async () => {
  const s = setup()
  s.gate.open()
  const outbox = s.make()
  outbox.add('MessageInbound', 'a')
  assert.deepEqual(s.state.calls, 1)
  await tick()
  assert.deepEqual(s.delivered, ['a'])
  assert.deepEqual(s.files(), [])
})

test('hubAway_KeptOnDisk_DeliveredInOrderWhenItIsBack', async () => {
  const s = setup()
  const outbox = s.make()
  for (const m of ['a', 'b', 'c']) outbox.add('MessageInbound', m)
  assert.equal(s.files().length, 3)
  s.gate.open()
  await tick()
  assert.deepEqual(s.delivered, ['a', 'b', 'c'])
  assert.deepEqual(s.files(), [])
})

test('processEndsWhileHubIsAway_NextRunDelivers', async () => {
  const s = setup()
  const first = s.make()
  first.add('MessageInbound', 'a')
  first.add('ReactionInbound', 'r')
  first.stop()
  s.gate.dispose()

  s.gate.open()
  const second = s.make()
  second.load()
  second.add('MessageInbound', 'new')
  await tick()
  assert.deepEqual(s.delivered, ['a', 'r', 'new'])
  assert.deepEqual(s.files(), [])
})

test('replyLost_MessageSentAgain_ReactionIsNot', async () => {
  const s = setup()
  s.gate.open()
  s.state.fail = new Error('connection lost')
  s.state.connected = false
  const outbox = s.make()
  outbox.add('ReactionInbound', 'r')
  outbox.add('MessageInbound', 'a')
  await tick()
  assert.ok(s.files().length === 1, 'the message waits on disk')
  s.state.fail = undefined
  await tick(40)
  assert.deepEqual(s.delivered, ['a'])
  assert.deepEqual(s.files(), [])
})

test('hubAwayForLong_NeverCountsAsRefused', async () => {
  const s = setup()
  s.gate.open()
  s.state.fail = new Error('connection lost')
  s.state.connected = false
  const outbox = s.make()
  outbox.add('MessageInbound', 'a')
  await tick(80)
  assert.ok(s.state.calls > 4)
  s.state.fail = undefined
  await tick(40)
  assert.deepEqual(s.delivered, ['a'])
})

test('hubAnswersErrorsForLong_NothingIsLost_OrderIsKept', async () => {
  // Messenger-BE is up but its Redis or database is not: every message is refused, far more often than five times.
  const s = setup()
  s.gate.open()
  s.state.fail = new Error('server error')
  const outbox = s.make()
  for (const m of ['a', 'b', 'c']) outbox.add('MessageInbound', m)
  await tick(200)
  assert.ok(s.state.calls > 10, `tried ${s.state.calls} times`)
  assert.equal(outbox.size, 3)
  assert.equal(s.files().length, 3)

  s.state.fail = undefined
  await tick(60)
  assert.deepEqual(s.delivered, ['a', 'b', 'c'])
  assert.deepEqual(s.files(), [])
  outbox.stop()
})

test('oneMessageRefusedForGood_DoesNotHoldUpTheOthers_AndEndsWithItsAge', async () => {
  let now = 1_000
  let bad = 0
  const good: unknown[] = []
  const s = setup({
    now: () => now,
    maxAgeMs: 1_000,
    deliver: async (_m, payload) => {
      if (payload === 'bad') {
        bad++
        throw new Error('server error')
      }
      good.push(payload)
    },
  })
  const clock = setInterval(() => { now += 5 }, 5)
  s.gate.open()
  const outbox = s.make()
  outbox.add('MessageInbound', 'bad')
  outbox.add('MessageInbound', 'one')
  await tick(120)
  assert.deepEqual(good, ['one'])
  outbox.add('MessageInbound', 'two') // sent at once, the refused one is only waiting for its next turn
  await tick(10)
  assert.deepEqual(good, ['one', 'two'])
  assert.equal(outbox.size, 1)
  const before = bad
  await tick(80)
  assert.ok(bad > before, 'still tried')
  now += 1_000
  await tick(40)
  assert.equal(outbox.size, 0)
  assert.deepEqual(s.files(), [])
  clearInterval(clock)
})

test('laterMessageIsNotSentBeforeAnEarlierOne_WhileThatIsTriedTheFirstTimes', async () => {
  const s = setup({ retryDelaysMs: [200, 200, 200] })
  s.gate.open()
  s.state.fail = new Error('server error')
  const outbox = s.make()
  outbox.add('MessageInbound', 'a')
  await tick(5)
  s.state.fail = undefined
  outbox.add('MessageInbound', 'b')
  await tick(10)
  assert.deepEqual(s.delivered, [])
  await tick(300)
  assert.deepEqual(s.delivered, ['a', 'b'])
})

test('bounded_OldestDropped', async () => {
  const s = setup({ maxItems: 2 })
  const outbox = s.make()
  await tick(1)
  for (const m of ['a', 'b', 'c', 'd']) outbox.add('MessageInbound', m)
  assert.equal(outbox.size, 2)
  assert.equal(s.files().length, 2)
  s.gate.open()
  await tick()
  assert.equal(s.delivered.length, 2)
  assert.equal(s.delivered.at(-1), 'd')
})

test('tooOld_Dropped', async () => {
  let now = 1_000
  const s = setup({ maxAgeMs: 100, now: () => now })
  const outbox = s.make()
  outbox.add('MessageInbound', 'old')
  now += 101
  outbox.add('MessageInbound', 'fresh')
  s.gate.open()
  await tick()
  assert.deepEqual(s.delivered, ['fresh'])
})

test('encryptedLikeTheRestOfTheState_AndReadBack', async () => {
  const keyring = loadStateKeyring({ CONNECTOR_STATE_KEY: crypto.randomBytes(32).toString('base64') })
  const s = setup()
  const cipher = () => SessionStateCipher.forSession(s.sessionDir, keyring)
  const opts = {
    sessionDir: s.sessionDir, gate: s.gate, deliver: async (_m: OutboxMethod, p: unknown) => void s.delivered.push(p),
    isConnected: () => true, log, cipher,
  }
  const first = new InboundOutbox(opts)
  first.add('MessageInbound', { text: 'very secret' })
  first.stop()
  s.gate.dispose()
  const raw = fs.readFileSync(path.join(s.dir, s.files()[0]), 'utf-8')
  assert.match(raw, /^qlarenc1:dek:/)
  assert.ok(!raw.includes('secret'))

  // A run without the key leaves the file alone.
  const keyless = new InboundOutbox({ ...opts, cipher: () => SessionStateCipher.forSession(s.sessionDir, loadStateKeyring({})) })
  keyless.load()
  assert.equal(keyless.size, 0)
  assert.equal(s.files().length, 1)

  s.gate.open()
  new InboundOutbox(opts).load()
  await tick()
  assert.deepEqual(s.delivered, [{ text: 'very secret' }])
})

test('wipedSession_IsNotRecreatedByAWaitingMessage', () => {
  const s = setup()
  const outbox = s.make()
  fs.rmSync(s.sessionDir, { recursive: true })
  outbox.add('MessageInbound', 'a')
  outbox.stop()
  s.gate.dispose()
  assert.ok(!fs.existsSync(s.sessionDir))
})

test('groupJoinRefused_DroppedAfterOneTry_MessagesBehindItStillGo', async () => {
  let failJoin = true
  const delivered: unknown[] = []
  const s = setup({
    deliver: async (method: OutboxMethod, payload: unknown) => {
      // A hub that predates GroupMembersJoined: the method does not exist there, so it always fails.
      if (method === 'GroupMembersJoined' && failJoin) throw new Error('Method does not exist')
      delivered.push(payload)
    },
  })
  s.gate.open()
  const outbox = s.make()
  outbox.add('GroupMembersJoined', 'join')
  outbox.add('MessageInbound', 'a')
  await tick(40)
  failJoin = false
  await tick(40)
  assert.deepEqual(delivered, ['a'], 'the join is not retried, the message is not held up')
  assert.deepEqual(s.files(), [])
})

test('groupJoinWhileHubAway_KeptOnDisk_DeliveredByNextRun', async () => {
  const s = setup()
  const first = s.make()
  first.add('GroupMembersJoined', 'join')
  first.stop()
  s.gate.dispose()

  s.gate.open()
  const second = s.make()
  second.load()
  await tick()
  assert.deepEqual(s.delivered, ['join'])
})
