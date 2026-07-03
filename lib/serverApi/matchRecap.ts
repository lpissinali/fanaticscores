/**
 * Server-side read of a `matchRecaps/{matchId}` document — the short factual
 * AI recap the scheduler generates when a match finishes (see
 * functions/src/matchRecap.ts). Zero api-football cost: one Firestore read.
 *
 * Fail-safe: returns null on missing doc / missing creds / any error, and the
 * match page simply renders without the report section (exactly the pre-recap
 * behaviour), so this can never break the page.
 */

import 'server-only';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

export interface MatchRecap {
  recap: string;
  generatedAt: number;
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

export async function getMatchRecap(matchId: string): Promise<MatchRecap | null> {
  try {
    const snap = await db().collection('matchRecaps').doc(matchId).get();
    if (!snap.exists) return null;
    const data = snap.data();
    if (!data?.recap || typeof data.recap !== 'string') return null;
    return { recap: data.recap, generatedAt: (data.generatedAt as number) ?? 0 };
  } catch {
    return null;
  }
}
