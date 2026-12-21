import { test } from 'node:test'
import assert from 'node:assert/strict'
import { joinedMembersOf } from './groupJoins'

const self = '628111@s.whatsapp.net'
const isSelf = (jid: string) => jid === self || jid === '999@lid'
const names = new Map([['627000@s.whatsapp.net', 'Retno']])
const nameOf = (jid: string) => names.get(jid) ?? ''

test('joinedMembersOf_Add_MapsEveryNewMember', () => {
  const members = joinedMembersOf('add', ['627000@s.whatsapp.net', '627001@s.whatsapp.net'], isSelf, nameOf)
  assert.deepEqual(members, [
    { jid: '627000@s.whatsapp.net', phoneJid: '627000@s.whatsapp.net', name: 'Retno' },
    { jid: '627001@s.whatsapp.net', phoneJid: '627001@s.whatsapp.net', name: '' },
  ])
})

test('joinedMembersOf_SelfAdded_IsLeftOut', () => {
  assert.deepEqual(joinedMembersOf('add', [self, { id: '999@lid', phoneNumber: self }], isSelf, nameOf), [])
})

test('joinedMembersOf_LidObject_CarriesPhoneJidAndReadableName', () => {
  const members = joinedMembersOf('add', [{ id: '555@lid', phoneNumber: '627002@s.whatsapp.net', notify: 'Budi' }], isSelf, nameOf)
  assert.deepEqual(members, [{ jid: '555@lid', phoneJid: '627002@s.whatsapp.net', name: 'Budi' }])
})

test('joinedMembersOf_LidWithoutPhoneOrName_StaysAnonymous', () => {
  assert.deepEqual(joinedMembersOf('add', ['556@lid', { id: '557@lid', notify: '_' }], isSelf, nameOf), [
    { jid: '556@lid', phoneJid: '', name: '' },
    { jid: '557@lid', phoneJid: '', name: '' },
  ])
})

test('joinedMembersOf_OtherActions_AreNotJoins', () => {
  for (const action of ['remove', 'promote', 'demote', 'modify']) {
    assert.deepEqual(joinedMembersOf(action, ['627000@s.whatsapp.net'], isSelf, nameOf), [])
  }
})

test('joinedMembersOf_Duplicates_CountedOnce', () => {
  assert.equal(joinedMembersOf('add', ['627001@s.whatsapp.net', '627001@s.whatsapp.net'], isSelf, nameOf).length, 1)
})
