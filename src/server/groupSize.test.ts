import { test } from 'node:test'
import assert from 'node:assert/strict'
import { participantCountAfter, participantCountOf } from './groupSize'

test('participantCountOf_ParticipantList_IsItsLength', () => {
  assert.equal(participantCountOf({ participants: [{}, {}, {}], size: 9 }), 3)
})

test('participantCountOf_NoList_FallsBackToSize', () => {
  assert.equal(participantCountOf({ size: 12 }), 12)
})

test('participantCountOf_NothingKnown_IsUndefined', () => {
  assert.equal(participantCountOf(undefined), undefined)
  assert.equal(participantCountOf(null), undefined)
  assert.equal(participantCountOf({}), undefined)
})

test('participantCountAfter_AddAndRemove_Adjust', () => {
  assert.equal(participantCountAfter(10, 'add', 2), 12)
  assert.equal(participantCountAfter(10, 'remove', 3), 7)
  assert.equal(participantCountAfter(1, 'remove', 5), 0)
})

test('participantCountAfter_RoleChanges_LeaveCountAlone', () => {
  for (const action of ['promote', 'demote', 'modify']) assert.equal(participantCountAfter(10, action, 1), 10)
})

test('participantCountAfter_NothingCached_StaysUnknown', () => {
  assert.equal(participantCountAfter(undefined, 'add', 1), undefined)
})
