/**
 * Rules for spotting outdated api-football snapshots, so pages hide them
 * instead of presenting them as current. Pure functions, client-safe.
 */

/** Longest possible match incl. extra time, penalties and delays. */
const MATCH_WINDOW_MS = 3.5 * 3_600_000;
/** An in-season table not recomputed for this long is outdated. */
const TABLE_MAX_AGE_MS = 21 * 86_400_000;

const FINISHED = new Set(['FT', 'AET', 'PEN', 'AWD', 'WO', 'FINISHED']);

/** Kickoff is long past, but the snapshot predates the final whistle. */
export function isOutdatedFixture(status: string, kickoffIso: string): boolean {
  if (FINISHED.has(status)) return false;
  const t = Date.parse(kickoffIso);
  return Number.isFinite(t) && Date.now() - t > MATCH_WINDOW_MS;
}

/** True when a table's own "last recomputed" stamp is too old. */
export function isOldTableStamp(updatedAt: string | null | undefined): boolean {
  const t = Date.parse(updatedAt ?? '');
  return Number.isFinite(t) && Date.now() - t > TABLE_MAX_AGE_MS;
}
