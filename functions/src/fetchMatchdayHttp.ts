/**
 * HTTP Cloud Function: builds a missing or outdated date page on request.
 *
 * Uses only data already stored in Firestore (see fd.ts). It never calls an
 * external API, so public traffic cannot use up any quota.
 */

import { onRequest } from 'firebase-functions/v2/https';
import type { MatchdayDoc } from './apiFootballFetch';
import { getDb } from './adminInit';
import { buildDay } from './fd';

export const fetchMatchdayHttp = onRequest(
  { cors: true, timeoutSeconds: 60 },
  async (req, res) => {
    const date = String(req.query.date ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
      res.status(400).json({ error: 'date param required (YYYY-MM-DD)' });
      return;
    }
    try {
      const snap = await getDb().collection('matchdays').doc(date).get();
      const doc = snap.data() as MatchdayDoc | undefined;
      // Today belongs to the scheduler, which has fresher data.
      const isToday = date === new Date().toISOString().slice(0, 10);
      if (doc && (isToday || doc.nextFetchAfter > Date.now())) {
        res.json({ cached: true });
        return;
      }
      res.json({ cached: false, built: await buildDay(date) });
    } catch (err) {
      console.error('[fetchMatchdayHttp] error', err);
      res.status(500).json({ error: 'build failed' });
    }
  }
);
