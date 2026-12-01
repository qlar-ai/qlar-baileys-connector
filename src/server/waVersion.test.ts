import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveWaVersion } from './waVersion'

const live = async () => ({ version: [2, 3000, 1056643362], isLatest: true })
const stale = async () => ({ version: [2, 3000, 1043857760], isLatest: true })
const failed = async () => ({ version: [2, 3000, 1000000000], isLatest: false, error: new Error('down') })
const bundled = [2, 3000, 1000000000]

test('resolveWaVersion_WebVersionAvailable_UsesWhatsAppWebRevision', async () => {
  const r = await resolveWaVersion({ fetchWeb: live, fetchBaileys: stale, bundled })
  assert.deepEqual(r.version, [2, 3000, 1056643362])
  assert.equal(r.source, 'web.whatsapp.com')
})

test('resolveWaVersion_WebFails_FallsBackToBaileysMaster', async () => {
  const r = await resolveWaVersion({ fetchWeb: failed, fetchBaileys: stale, bundled })
  assert.deepEqual(r.version, [2, 3000, 1043857760])
  assert.equal(r.source, 'baileys-master')
})

test('resolveWaVersion_WebThrows_FallsBackToBaileysMaster', async () => {
  const r = await resolveWaVersion({ fetchWeb: async () => { throw new Error('boom') }, fetchBaileys: stale, bundled })
  assert.equal(r.source, 'baileys-master')
})

test('resolveWaVersion_BothThrow_UsesPackageDefault', async () => {
  const boom = async () => { throw new Error('boom') }
  const r = await resolveWaVersion({ fetchWeb: boom, fetchBaileys: boom, bundled })
  assert.equal(r.source, 'bundled')
  assert.deepEqual(r.version, bundled)
})

test('resolveWaVersion_BothFail_UsesBundledVersion', async () => {
  const r = await resolveWaVersion({ fetchWeb: failed, fetchBaileys: failed, bundled })
  assert.deepEqual(r.version, [2, 3000, 1000000000])
  assert.equal(r.source, 'bundled')
})
