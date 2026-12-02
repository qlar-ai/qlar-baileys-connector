import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { DataDirLock, LOCK_FILE } from './dataDirLock'

const log = { info() {}, warn() {}, error() {} }
const fast = { log, onLost: () => undefined, heartbeatMs: 20, staleMs: 400, pollMs: 30 }
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const newDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lock-'))

test('secondConnector_WaitsWhileTheFirstIsAlive_TakesOverWhenItStops', async () => {
  const dir = newDir()
  const first = await DataDirLock.acquire(dir, fast)
  let second: DataDirLock | null = null
  const waiting = DataDirLock.acquire(dir, fast).then((lock) => { second = lock })
  await tick(900) // more than twice staleMs: a live holder is never taken over
  assert.equal(second, null)

  first!.release()
  await waiting
  assert.ok(second)
  ;(second as DataDirLock).release()
  assert.ok(!fs.existsSync(path.join(dir, LOCK_FILE)))
})

test('crashedHolder_IsTakenOver', async () => {
  const dir = newDir()
  fs.writeFileSync(path.join(dir, LOCK_FILE), JSON.stringify({ id: 'dead', beat: 7 }))
  const lock = await DataDirLock.acquire(dir, fast)
  assert.notEqual(JSON.parse(fs.readFileSync(path.join(dir, LOCK_FILE), 'utf-8')).id, 'dead')
  lock!.release()
})

test('severalWaitersOnACrashedHolder_ExactlyOneGetsIt', async () => {
  const dir = newDir()
  fs.writeFileSync(path.join(dir, LOCK_FILE), '{"id":"dead"}')
  let cancelled = false
  const held: DataDirLock[] = []
  const all = Array.from({ length: 4 }, () =>
    DataDirLock.acquire(dir, { ...fast, isCancelled: () => cancelled }).then((lock) => { if (lock) held.push(lock) }))
  await tick(1500)
  assert.equal(held.length, 1)
  cancelled = true
  await Promise.all(all)
  held[0].release()
})

test('holderThatWasFrozen_IsToldItLostTheDirectory', async () => {
  const dir = newDir()
  let lost = 0
  const lock = await DataDirLock.acquire(dir, { ...fast, onLost: () => { lost++ } })
  fs.writeFileSync(path.join(dir, LOCK_FILE), '{"id":"other"}')
  await tick(100)
  assert.equal(lost, 1)
  lock!.release() // must not remove the other one's lock
  assert.ok(fs.existsSync(path.join(dir, LOCK_FILE)))
})

test('directoryThatCannotBeLocked_DoesNotStopTheConnector', async () => {
  const lock = await DataDirLock.acquire(path.join(newDir(), 'missing'), fast)
  assert.ok(lock)
  lock.release()
})
