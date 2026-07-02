/**
 * Materialized multi-group competition aggregation (WC, EURO, CWC…), backed
 * by Firestore.
 *
 * Why this exists:
 * The multi-group competition page rebuilds standings + scorers from the full
 * season fixture list plus ONE /fixtures/events call per played match (§4 of
 * lib/serverApi/README.md). The per-endpoint layers (shared afCache +
 * per-instance single-flight) cap the upstream cost, but the *aggregation
 * fan-out itself* re-ran on every render and had no cross-instance stampede
 * protection: N instances warming the World Cup page at kickoff each fanned
 * out to dozens of event endpoints.
 *
 * This module materializes the final computed CompetitionDetailData in one
 * Firestore doc per competition (`compAgg/{code}`). fetchCompetitionDetail
 * serves the doc while it's fresh — a render becomes ONE Firestore read, zero
 * api-football calls, zero afCache reads — and only recomputes (then rewrites
 * the doc) when it expires. Freshness mirrors the adaptive hot/idle windows:
 *   • hot (live / just-finished / imminent kickoff) → AF_LIVE_TTL_SECONDS (2 min)
 *   • idle                                          → 1 h (same as the idle TTL)
 * A doc written idle flips to the hot window automatically once its recorded
 * next kickoff is < 30 min away, so a match can't start behind a stale doc.
 *
 * Design notes (same fail-safe posture as sharedCache.ts / dailyBudget.ts):
 * - Best-effort: any Firestore error → null → caller computes as before.
 * - The payload is stored as a JSON string (like afCache bodies): avoids
 *   Firestore's nested-array and undefined-property restrictions.
 * - No locks: worst case two instances recompute concurrently once per expiry,
 *   which the per-endpoint caches already make cheap.
 */

import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { AF_LIVE_TTL_SECONDS } from './config';
import type { CompetitionDetailData } from './competitionDetails';

const COLLECTION = 'compAgg';

/** Idle read window — matches the default idle TTL of the endpoints it replaces. */
const IDLE_TTL_SECONDS = 3600;
/** Treat the doc as hot this long before its recorded next kickoff (mirrors isCompHot). */
const IMMINENT_MS = 30 * 60_000;

interface CompAggDoc {
  /** JSON.stringify'd CompetitionDetailData. */
  json: string;
  computedAt: number;      // epoch ms
  hot: boolean;            // was the competition hot when computed?
  nextKickoff: number | null; // epoch ms of the soonest not-finished fixture
  code: string;            // for Firestore-console inspection
}

function adminApp() {
  const apps = getApps();
  if (apps.length) return apps[0];
  return initializeApp();
}

let dbSingleton: FirebaseFirestore.Firestore | null = null;
function db(): FirebaseFirestore.Firestore {
  if (!dbSingleton) dbSingleton = getFirestore(adminApp());
  return dbSingleton;
}

/**
 * Returns the materialized aggregation for `code` if it's still fresh under
 * the adaptive window, else null (caller computes + rewrites).
 */
export async function readCompAgg(code: string): Promise<CompetitionDetailData | null> {
  try {
    const snap = await db().collection(COLLECTION).doc(code).get();
    if (!snap.exists) return null;
    const doc = snap.data() as CompAggDoc | undefined;
    if (!doc?.json) return null;

    const now = Date.now();
    // Hot if computed hot, or if the next kickoff recorded at compute time is
    // now imminent/past — the doc must not idle through a kickoff.
    const effectiveHot =
      doc.hot || (doc.nextKickoff !== null && now > doc.nextKickoff - IMMINENT_MS);
    const maxAgeMs = (effectiveHot ? AF_LIVE_TTL_SECONDS : IDLE_TTL_SECONDS) * 1000;
    if (now - doc.computedAt > maxAgeMs) return null;

    return JSON.parse(doc.json) as CompetitionDetailData;
  } catch {
    return null;
  }
}

/**
 * Stores a freshly computed aggregation. Fire-and-forget — failures are
 * swallowed; the next render simply recomputes.
 */
export function writeCompAgg(
  code: string,
  data: CompetitionDetailData,
  hot: boolean,
): void {
  try {
    const nextKickoffIso = data.upcomingFixtures[0]?.utcDate ?? null;
    const nextKickoff = nextKickoffIso ? Date.parse(nextKickoffIso) : null;
    const doc: CompAggDoc = {
      json: JSON.stringify(data),
      computedAt: Date.now(),
      hot,
      nextKickoff: Number.isFinite(nextKickoff as number) ? nextKickoff : null,
      code,
    };
    void db().collection(COLLECTION).doc(code).set(doc)
      .catch(() => { /* best-effort */ });
  } catch {
    /* best-effort */
  }
}
