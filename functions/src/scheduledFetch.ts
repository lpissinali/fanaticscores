/**
 * Scheduled Cloud Function -- runs every minute via Cloud Scheduler.
 * Checks whether today's Firestore doc needs refreshing and fetches if so.
 * Also generates an AI brief via Claude Haiku (rate-limited to 5 min).
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import { defineSecret } from 'firebase-functions/params';
import { afApiKey, fetchMatchday, type MatchdayDoc, type MatchData } from './apiFootballFetch';
import { generateAiBrief } from './aiBrief';
import { pingIndexNow, matchUrl } from './indexNow';
import { generateMatchRecaps, type FinishedPair } from './matchRecap';
import { getDb } from './adminInit';

function briefIsInvalid(doc: MatchdayDoc): boolean {
  return !doc.aiBrief || doc.aiBrief === 'No matches scheduled today.' || doc.aiBrief === 'Unable to generate brief right now.';
}

export const anthropicApiKey = defineSecret('ANTHROPIC_API_KEY');

const db = getDb;

export const scheduledMatchFetch = onSchedule(
  { schedule: 'every 1 minutes', secrets: [afApiKey, anthropicApiKey], timeoutSeconds: 120 },
  async () => {
    const today = new Date().toISOString().slice(0, 10);
    const now   = Date.now();
    const ref   = db().collection('matchdays').doc(today);

    const snap = await ref.get();
    if (snap.exists) {
      const data = snap.data() as MatchdayDoc;
      if (data.nextFetchAfter && data.nextFetchAfter > now) {
        // No brief to write for an empty doc (it would be rewritten every minute).
        if (data.competitions.length > 0 && briefIsInvalid(data)) {
          console.log('[scheduledFetch] doc fresh but brief missing/invalid -- generating');
          const briefResult = await generateAiBrief(
            data.competitions, data.hasLive, null, 0, anthropicApiKey.value(),
            data.aiBriefStateHash,
          );
          if (briefResult.brief) {
            await ref.update({
              aiBrief:           briefResult.brief,
              aiBriefGeneratedAt: briefResult.generatedAt,
              aiBriefStateHash:   briefResult.stateHash ?? '',
            });
          }
        } else {
          console.log('[scheduledFetch] skipping -- next fetch not yet due');
        }
        return;
      }
    }

    console.log('[scheduledFetch] fetching ' + today);
    const newDoc = await fetchMatchday(today, afApiKey.value());

    let docToWrite: MatchdayDoc = newDoc;
    if (newDoc.hadErrors && newDoc.competitions.length === 0 && snap.exists) {
      const existingDoc = snap.data() as MatchdayDoc;
      if (existingDoc.competitions && existingDoc.competitions.length > 0) {
        console.log('[scheduledFetch] rate-limited -- preserving ' + existingDoc.competitions.length + ' existing comps');
        docToWrite = {
          ...newDoc,
          competitions: existingDoc.competitions,
          featured:     newDoc.featured ?? existingDoc.featured ?? null,
        };
      }
    }

    const existingData = snap.exists ? snap.data() as MatchdayDoc : null;
    const briefResult = await generateAiBrief(
      docToWrite.competitions,
      docToWrite.hasLive,
      existingData && !briefIsInvalid(existingData) ? existingData.aiBrief : null,
      existingData && !briefIsInvalid(existingData) ? existingData.aiBriefGeneratedAt : 0,
      anthropicApiKey.value(),
      existingData?.aiBriefStateHash,
    );
    docToWrite = {
      ...docToWrite,
      aiBrief:           briefResult.brief,
      aiBriefGeneratedAt: briefResult.generatedAt,
      aiBriefStateHash:   briefResult.stateHash ?? '',
    };

    // ── IndexNow: submit newly finished matches (Bing/Yandex/Seznam/Naver) ──
    // A match page's content is final at FT — that's when it's worth telling
    // the participating engines about it. Track what's been pinged per date so
    // each match is submitted exactly once. Fire-and-forget after the doc write.
    const FINISHED = new Set(['FT', 'AET', 'PEN']);
    const prevPinged = existingData?.indexNowPinged ?? [];
    const newlyFinished: MatchData[] = docToWrite.competitions
      .flatMap(c => c.matches)
      .filter(m => FINISHED.has(m.status) && !prevPinged.includes(m.id));
    docToWrite = {
      ...docToWrite,
      indexNowPinged: [...prevPinged, ...newlyFinished.map(m => m.id)],
    };

    await ref.set(docToWrite);
    console.log('[scheduledFetch] wrote ' + today + ' hasLive=' + docToWrite.hasLive + ' comps=' + docToWrite.competitions.length + ' brief=' + !!briefResult.brief);

    if (newlyFinished.length > 0) {
      const urls = [
        ...newlyFinished.map(m => matchUrl(m, today)),
        // The date page's content changed too (new results on it).
        `https://www.fanaticscores.com/en/${today}`,
        'https://www.fanaticscores.com/en/today',
      ];
      await pingIndexNow(urls); // never throws
    }

    // ── AI match recaps: unique indexable prose per finished match ─────────
    // Same trigger as IndexNow (a match newly at FT/AET/PEN) but tracked
    // separately in `recapGenerated`, since a failed recap must retry on a
    // later run while the IndexNow ping shouldn't repeat. Capped per run
    // inside generateMatchRecaps; only successful writes are marked done.
    const prevRecapped = existingData?.recapGenerated ?? [];
    const recapPairs: FinishedPair[] = docToWrite.competitions.flatMap(c =>
      c.matches
        .filter(m => FINISHED.has(m.status) && !prevRecapped.includes(m.id))
        .map(m => ({ comp: c, match: m })),
    );
    if (recapPairs.length > 0) {
      const recapped = await generateMatchRecaps(recapPairs, today, afApiKey.value(), anthropicApiKey.value());
      if (recapped.length > 0) {
        await ref.update({ recapGenerated: [...prevRecapped, ...recapped] });
      }
    }
  }
);
