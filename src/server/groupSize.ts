/*
  How many people a group has, kept in step with WhatsApp's own events.

  No Baileys import, so it is testable. Upstream uses the count for the Test server's group-size rule,
  and an unknown count passes that rule — so every doubtful case here answers "unknown" (undefined)
  rather than a guess.
*/

/** The participant count a fetched `groupMetadata` reports, or undefined when it reports none. */
export function participantCountOf(
  meta: { size?: number | null; participants?: unknown[] | null } | null | undefined,
): number | undefined {
  if (!meta) return undefined

  // The participant list is what was actually fetched; `size` is WhatsApp's own figure and only
  // fills in when the list is missing.
  if (Array.isArray(meta.participants)) return meta.participants.length
  if (typeof meta.size === 'number' && meta.size >= 0) return meta.size

  return undefined
}

/**
 * The count after a `group-participants.update`, from the count we had before.
 *
 * Undefined in → undefined out: with nothing cached there is nothing to adjust, and the next message
 * fetches the metadata fresh. Promote, demote and modify (a LID change) leave the number alone.
 */
export function participantCountAfter(
  current: number | undefined,
  action: string,
  changed: number,
): number | undefined {
  if (current === undefined) return undefined

  switch (action) {
    case 'add':
      return current + changed
    case 'remove':
      return Math.max(0, current - changed)
    default:
      return current
  }
}
