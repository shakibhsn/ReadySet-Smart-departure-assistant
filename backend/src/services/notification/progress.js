// PURE: should a reminder be skipped because the user already told ReadySet how far they are?
// The user's own taps ("Start preparing", "I'm ready", "I left") are the only evidence used: nothing is inferred.
//   - once they have left, no reminder about this occurrence makes sense any more;
//   - once they started preparing or are ready, "time to start preparing" reminders are pointless;
//   - cancelling the preparation tracker (cancelledAt) says nothing about the trip, so it suppresses nothing.
const PREP_KINDS = new Set(['prep', 'prep_soon', 'prep_now'])

/** @param kind reminder kind (in-app: upcoming/prep_soon/prep_now/departure_soon/departure_now/checklist; email: upcoming/prep/departure) */
export function suppressedByProgress(kind, log) {
  if (!log) return false
  if (log.leftAt) return true
  if (PREP_KINDS.has(kind)) return Boolean(log.prepStartedAt || log.readyAt)
  return false
}

/** Key used to look a log up for one occurrence (logs are keyed by the occurrence's ORIGINAL generated start). */
export const progressKey = (eventId, originalStart) => `${eventId}|${originalStart.toISOString()}`
