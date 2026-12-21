import { isReadableName } from './mentionBook'

/*
  Who just joined a group, in the shape Messenger-BE's `GroupMembersJoined` takes.

  No Baileys import, so it is testable under tsx. The caller supplies the two things only the live
  socket knows: whether a jid is this number's own, and a name learned for a jid.
*/

/** One member who joined. `name` is '' when no readable name is known — the usual case for a join. */
export interface JoinedMember {
  jid: string
  /** The member's phone jid when WhatsApp supplied one; the same as `jid` for a phone-jid room. */
  phoneJid: string
  name: string
}

/** A participant as `group-participants.update` carries it: a bare jid, or a contact-shaped object. */
type RawParticipant = string | { id?: string | null; phoneNumber?: string | null; lid?: string | null; name?: string | null; notify?: string | null } | null | undefined

/**
 * The members an `add` event brought in, our own number left out.
 *
 * Anything but `add` yields nothing: promote, demote, modify and remove are not joins. A name is
 * taken from what we already learned (speech or metadata), then from the event itself when WhatsApp
 * put a readable one there; otherwise it stays empty and upstream greets "member baru".
 */
export function joinedMembersOf(
  action: string,
  participants: readonly RawParticipant[] | null | undefined,
  isSelf: (jid: string) => boolean,
  nameOf: (jid: string) => string,
): JoinedMember[] {
  if (action !== 'add' || !participants) return []

  const members: JoinedMember[] = []
  const seen = new Set<string>()

  for (const p of participants) {
    const jid = typeof p === 'string' ? p : (p?.id ?? '')
    if (!jid || seen.has(jid)) continue
    seen.add(jid)

    const phoneJid = typeof p === 'string' ? (jid.endsWith('@lid') ? '' : jid) : (p?.phoneNumber ?? (jid.endsWith('@lid') ? '' : jid))
    if (isSelf(jid) || (phoneJid && isSelf(phoneJid))) continue

    const supplied = typeof p === 'string' ? '' : (p?.notify ?? p?.name ?? '').trim()
    const learned = nameOf(jid) || (phoneJid ? nameOf(phoneJid) : '')
    const name = learned || (isReadableName(supplied) ? supplied : '')

    members.push({ jid, phoneJid, name })
  }

  return members
}
