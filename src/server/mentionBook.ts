/*
  Who is who in the rooms this number is in, and the translation between "@<id>" (what travels on
  the wire) and "@<name>" (what people and the agent read).

  Kept free of any Baileys import so it can be tested on its own; `waSession` owns one and feeds it.

  The one rule every method here keeps: the bot never learns, resolves or mentions itself. Its own
  number is in every group's participant list with its own WhatsApp name, and once that name was in
  the book an inbound "@<our id>" became "@<our name>" in the agent's text, the agent wrote it back,
  and the outbound side turned it into a real mention of ourselves.
*/

/** The numeric part of a jid — the form a mention takes inside message text. */
export function jidDigits(jid: string | null | undefined): string {
  return (jid ?? '').split('@')[0]?.split(':')[0] ?? ''
}

/**
 * Whether a name is something a person could read. WhatsApp lets people set a profile name of "_"
 * or "." to look anonymous; such a name is treated as no name at all, so it is never learned and
 * never shown to the agent as who is speaking.
 */
export function isReadableName(name: string | null | undefined): boolean {
  return /[\p{L}\p{N}]/u.test(name ?? '')
}

/**
 * Removes "@<own id>" from inbound group text.
 *
 * The mention has already done its job — `readAddressing` records that the message addresses us —
 * and left in, it is either a raw id the agent repeats or, worse, our own name it then @mentions.
 * Only ids that are ours are touched; other members' mentions stay exactly as they arrived.
 *
 * A message that was nothing but the mention keeps its original text: a bare "@bot" is still a
 * message somebody sent us, and an empty one would be dropped.
 */
export function stripOwnMentions(text: string, ownDigits: readonly string[]): string {
  const own = ownDigits.filter(Boolean)
  if (own.length === 0 || !text.includes('@')) return text

  let out = text
  let removed = false

  for (const digits of own) {
    // Not followed by another digit, so our id is never cut out of a longer number. A comma or
    // colon right after it ("@bot, halo") goes with it.
    const pattern = new RegExp(`@${digits}(?!\\d)[,:]?`, 'g')
    const next = out.replace(pattern, '')

    if (next !== out) removed = true
    out = next
  }

  if (!removed) return text

  out = out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .trim()

  return out || text
}

/**
 * The name to report for whoever sent a message, best source first:
 *   1. their WhatsApp profile name, when it is readable;
 *   2. a name learned for them earlier (group metadata, or a readable name they used before);
 *   3. their phone number, when one of their jids is a phone jid;
 *   4. nothing.
 */
export function senderNameOf(
  pushName: string | null | undefined,
  learnedName: string | null | undefined,
  jids: readonly (string | null | undefined)[],
): string {
  if (isReadableName(pushName)) return pushName!.trim()
  if (isReadableName(learnedName)) return learnedName!.trim()

  // In a LID group the participant is `<lid>@lid` and Baileys puts the phone jid in
  // `participantAlt`; in a phone-addressed group it is the other way round. Only a phone jid is a
  // phone number — a LID formatted as "+<digits>" would be a number that does not exist.
  const phone = jids.find((jid) => !!jid && jid.endsWith('@s.whatsapp.net'))
  const digits = jidDigits(phone)

  return digits ? `+${digits}` : ''
}

export class MentionBook {
  /*
    Display names, learned as people speak.

    WhatsApp does not put names in a message's text. When somebody types "@Mega Syintia" what
    travels is "@270875081363521" — the name you see is rendered by your own client from the
    `mentionedJid` list. So an assistant reading the raw text sees a phone-number-shaped id, and
    duly repeats it back, which is how it ended up writing "Halo mba Syintia (@270875081363521)".

    `pushName` is the one reliable source, and it arrives with each message its owner sends. Group
    metadata sometimes carries names too, but for privacy-migrated (LID) rooms those are usually
    blank unless the person is in your address book — so metadata seeds this map, and speech fills
    it in.

    Keyed on the digits of a jid rather than the whole thing, because the same person reaches us
    as `…@s.whatsapp.net` in one place and `…@lid` in another, and a mention in text carries only
    the digits.
  */
  private readonly displayNames = new Map<string, string>()
  // The full jid each person was last seen under, keyed the same way. A mention has to go back out
  // in the domain the room actually uses — a lid room will not resolve an @s.whatsapp.net jid.
  private readonly knownJids = new Map<string, string>()

  /**
   * @param ownJids This number's own jids (phone jid and LID), read on every call because they are
   *   unknown until the socket opens and change when a different number is linked.
   */
  constructor(private readonly ownJids: () => readonly (string | null | undefined)[]) {}

  /** The digits of our own jids, for callers that strip our mentions out of inbound text. */
  ownDigits(): string[] {
    return this.ownJids().map(jidDigits).filter(Boolean)
  }

  private isOwn(digits: string): boolean {
    return this.ownDigits().includes(digits)
  }

  /**
   * Records every member of a group, so a mention does not depend on having heard them speak.
   *
   * Names are taken only when WhatsApp actually supplies a readable one — `notify`/`name` are
   * usually blank in a LID room unless the person is in your address book, and a blank is left
   * blank rather than filled with the id. The jid is the part that matters: with it, "@<id>" in an
   * outgoing message becomes a real mention even for somebody with no name at all.
   *
   * Our own entry is skipped: the bot never mentions itself.
   */
  rememberParticipants(
    participants: { id?: string | null; name?: string | null; notify?: string | null }[] | null | undefined,
  ): void {
    if (!participants) return

    for (const p of participants) {
      const digits = jidDigits(p?.id)
      if (!digits || this.isOwn(digits)) continue

      // Never downgrade a name learned from speech, which is the more current of the two.
      if (!this.knownJids.has(digits)) this.knownJids.set(digits, p.id!)

      const supplied = (p.notify ?? p.name ?? '').trim()
      if (isReadableName(supplied) && !this.displayNames.has(digits)) this.displayNames.set(digits, supplied)
    }
  }

  /** Records somebody's display name against the digits of their jid. Never our own, never junk. */
  rememberName(jid: string | null | undefined, pushName: string | null | undefined): void {
    if (!jid || !isReadableName(pushName)) return

    const digits = jidDigits(jid)
    if (!digits || this.isOwn(digits)) return

    // Latest wins. People rename themselves, and the newest thing they answered to is the name
    // the room will recognise.
    this.displayNames.set(digits, pushName!.trim())
    this.knownJids.set(digits, jid)
  }

  /** The name learned for a jid, or '' when none is known. */
  nameOf(jid: string | null | undefined): string {
    const digits = jidDigits(jid)

    return digits ? (this.displayNames.get(digits) ?? '') : ''
  }

  /**
   * Rewrites "@<id>" in inbound text to "@<display name>".
   *
   * Driven by `mentionedJid` rather than by scanning for digit runs, so an ordinary number in a
   * sentence — a price, a year, a phone number somebody typed out — is never mistaken for a
   * mention. An id we have no name for is left exactly as it arrived.
   */
  namesForIds(text: string, mentionedJids: readonly (string | null | undefined)[] | null | undefined): string {
    const mentioned = mentionedJids ?? []
    if (mentioned.length === 0) return text

    let out = text

    for (const jid of mentioned) {
      const digits = jidDigits(jid)
      if (!digits || this.isOwn(digits)) continue

      const name = this.displayNames.get(digits)
      if (!name) continue

      out = out.split(`@${digits}`).join(`@${name}`)
    }

    return out
  }

  /**
   * Turns "@<display name>" in an outgoing message back into a real WhatsApp mention.
   *
   * Longest name first, so "@Mega Syintia" is not half-matched by a "@Mega" who also exists. A
   * name we cannot resolve is left as plain text: the worst outcome is a mention that does not
   * light up, never a mention pointing at the wrong person — and never a mention of ourselves.
   */
  idsForNames(text: string): { text: string; mentions: string[] } {
    if (!text.includes('@')) return { text, mentions: [] }

    const own = this.ownDigits()
    let out = text

    // Names first, longest wins, so "@Mega Syintia" is not half-matched by a "@Mega" who exists.
    const byLongestName = [...this.displayNames.entries()]
      .filter(([digits]) => !own.includes(digits))
      .sort(([, a], [, b]) => b.length - a.length)

    for (const [digits, name] of byLongestName) {
      if (!name) continue

      const needle = `@${name}`
      if (!out.includes(needle)) continue

      out = out.split(needle).join(`@${digits}`)
    }

    /*
      Then collect ids, which is the same scan for both routes.

      Names have just become ids above, and an id may also have been written directly — a member
      nobody has a name for, or one the agent copied out of the history. Both are the wire form a
      mention needs, so the two cases converge here rather than being handled twice.

      Only ids we recognise are claimed. An unknown one stays plain text: mentioning a jid that is
      not in the room does nothing useful and asks WhatsApp about a stranger. Our own id is never
      claimed, even if the agent wrote it out.
    */
    const mentions = [
      ...new Set(
        [...out.matchAll(/@(\d{5,})/g)]
          .map((m) => m[1]!)
          .filter((digits) => !own.includes(digits) && this.knownJids.has(digits))
          .map((digits) => this.jidForDigits(digits)),
      ),
    ]

    return { text: out, mentions }
  }

  /**
   * Rebuilds a full jid from the digits we cached, preferring whichever domain we have actually
   * seen this person under.
   */
  private jidForDigits(digits: string): string {
    return this.knownJids.get(digits) ?? `${digits}@s.whatsapp.net`
  }
}
