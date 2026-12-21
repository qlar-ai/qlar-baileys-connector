import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isReadableName, jidDigits, MentionBook, senderNameOf, stripOwnMentions } from './mentionBook'

// The incident: our number is 6281234567890 on the phone side and 263853430579451 as a LID, and
// its WhatsApp name is "Crypto Retail Indonesia".
const OWN_PN = '6281234567890:12@s.whatsapp.net'
const OWN_LID = '263853430579451:12@lid'
const OWN_DIGITS = ['6281234567890', '263853430579451']
const OWN_NAME = 'Crypto Retail Indonesia'

const book = () => new MentionBook(() => [OWN_PN, OWN_LID])

test('jidDigits_DeviceAndDomain_AreDropped', () => {
  assert.equal(jidDigits(OWN_LID), '263853430579451')
  assert.equal(jidDigits('6281234567890@s.whatsapp.net'), '6281234567890')
  assert.equal(jidDigits(undefined), '')
})

test('isReadableName_LettersOrDigits_OnlyThoseCount', () => {
  assert.equal(isReadableName('Mega'), true)
  assert.equal(isReadableName('Ánh'), true)
  assert.equal(isReadableName('007'), true)
  assert.equal(isReadableName('_'), false)
  assert.equal(isReadableName(' . '), false)
  assert.equal(isReadableName(''), false)
  assert.equal(isReadableName(null), false)
})

test('stripOwnMentions_OwnLid_IsRemoved', () => {
  assert.equal(
    stripOwnMentions('@263853430579451 @agent halo, kamu bisa bantu apa aja di grup ini?', OWN_DIGITS),
    '@agent halo, kamu bisa bantu apa aja di grup ini?',
  )
})

test('stripOwnMentions_OwnPhoneId_IsRemoved', () => {
  assert.equal(stripOwnMentions('halo @6281234567890, bisa bantu?', OWN_DIGITS), 'halo bisa bantu?')
})

test('stripOwnMentions_OtherMembers_AreKept', () => {
  assert.equal(
    stripOwnMentions('@263853430579451 tolong sapa @270875081363521 ya', OWN_DIGITS),
    'tolong sapa @270875081363521 ya',
  )
})

test('stripOwnMentions_LongerNumberStartingWithOurId_IsKept', () => {
  assert.equal(stripOwnMentions('@2638534305794519 halo', OWN_DIGITS), '@2638534305794519 halo')
})

test('stripOwnMentions_BareMention_KeepsOriginalText', () => {
  assert.equal(stripOwnMentions('@263853430579451', OWN_DIGITS), '@263853430579451')
  assert.equal(stripOwnMentions(' @263853430579451 @6281234567890 ', OWN_DIGITS), ' @263853430579451 @6281234567890 ')
})

test('stripOwnMentions_NoOwnIdentity_LeavesTextAlone', () => {
  assert.equal(stripOwnMentions('@263853430579451 halo', []), '@263853430579451 halo')
})

test('stripOwnMentions_NothingToStrip_ReturnsTextUnchanged', () => {
  assert.equal(stripOwnMentions('  halo   semua  ', OWN_DIGITS), '  halo   semua  ')
})

test('rememberParticipants_OwnEntry_IsNeverLearned', () => {
  const b = book()
  b.rememberParticipants([
    { id: '263853430579451@lid', notify: OWN_NAME },
    { id: '270875081363521@lid', notify: 'Mega Syintia' },
  ])

  assert.equal(b.nameOf('263853430579451@lid'), '')
  assert.equal(b.nameOf('270875081363521@lid'), 'Mega Syintia')
})

test('rememberName_OwnJid_IsNeverLearned', () => {
  const b = book()
  b.rememberName('6281234567890@s.whatsapp.net', OWN_NAME)
  b.rememberName('263853430579451@lid', OWN_NAME)

  assert.equal(b.nameOf('6281234567890@s.whatsapp.net'), '')
  assert.equal(b.nameOf('263853430579451@lid'), '')
})

test('rememberName_JunkName_IsNotLearned', () => {
  const b = book()
  b.rememberName('270875081363521@lid', 'Mega Syintia')
  b.rememberName('270875081363521@lid', '_')

  // The junk name neither replaces the good one nor gets learned on its own.
  assert.equal(b.nameOf('270875081363521@lid'), 'Mega Syintia')

  b.rememberName('111112222233333@lid', '_')
  assert.equal(b.nameOf('111112222233333@lid'), '')
})

test('namesForIds_OwnId_IsNotRewrittenToOurName', () => {
  const b = book()
  b.rememberParticipants([{ id: '263853430579451@lid', notify: OWN_NAME }])
  b.rememberName('270875081363521@lid', 'Mega Syintia')

  assert.equal(
    b.namesForIds('@263853430579451 sapa @270875081363521', ['263853430579451@lid', '270875081363521@lid']),
    '@263853430579451 sapa @Mega Syintia',
  )
})

test('idsForNames_OurOwnName_NeverBecomesAMention', () => {
  const b = book()
  b.rememberParticipants([{ id: '263853430579451@lid', notify: OWN_NAME }])
  b.rememberName('270875081363521@lid', 'Mega Syintia')

  const out = b.idsForNames(`@${OWN_NAME} di sini. Halo @Mega Syintia!`)

  assert.equal(out.text, `@${OWN_NAME} di sini. Halo @270875081363521!`)
  assert.deepEqual(out.mentions, ['270875081363521@lid'])
})

test('idsForNames_OurOwnIdWrittenOut_IsNotClaimed', () => {
  const b = book()
  b.rememberName('270875081363521@lid', 'Mega Syintia')

  const out = b.idsForNames('@263853430579451 dan @6281234567890 dan @270875081363521')

  assert.deepEqual(out.mentions, ['270875081363521@lid'])
})

test('idsForNames_LearnedBeforeIdentityKnown_StillNeverMentionsUs', () => {
  // The socket's identity can arrive after a name was cached; the book reads it on every call.
  let own: string[] = []
  const b = new MentionBook(() => own)
  b.rememberName('263853430579451@lid', OWN_NAME)
  own = [OWN_PN, OWN_LID]

  const out = b.idsForNames(`@${OWN_NAME} halo`)

  assert.equal(out.text, `@${OWN_NAME} halo`)
  assert.deepEqual(out.mentions, [])
})

test('senderNameOf_ReadablePushName_IsUsed', () => {
  assert.equal(senderNameOf('Budi', 'Old Name', ['1@lid', '6281@s.whatsapp.net']), 'Budi')
})

test('senderNameOf_JunkPushName_FallsBackToLearnedName', () => {
  assert.equal(senderNameOf('_', 'Mega Syintia', ['270875081363521@lid', '6281111@s.whatsapp.net']), 'Mega Syintia')
})

test('senderNameOf_NoName_FallsBackToPhoneFromParticipantAlt', () => {
  assert.equal(senderNameOf('_', '', ['270875081363521@lid', '6281111222333@s.whatsapp.net']), '+6281111222333')
})

test('senderNameOf_PhoneAddressedGroup_UsesParticipantNotLidAlt', () => {
  assert.equal(senderNameOf(undefined, '', ['6281111222333@s.whatsapp.net', '270875081363521@lid']), '+6281111222333')
})

test('senderNameOf_OnlyLidKnown_IsEmpty', () => {
  assert.equal(senderNameOf('.', undefined, ['270875081363521@lid', undefined]), '')
})
