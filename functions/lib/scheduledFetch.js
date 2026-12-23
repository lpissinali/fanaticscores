"use strict";
/**
 * Scheduled Cloud Function -- runs every minute via Cloud Scheduler.
 * Checks whether today's Firestore doc needs refreshing and fetches if so.
 * Also generates an AI brief via Claude Haiku (rate-limited to 5 min).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.scheduledMatchFetch = exports.anthropicApiKey = void 0;
const scheduler_1 = require("firebase-functions/v2/scheduler");
const params_1 = require("firebase-functions/params");
const apiFootballFetch_1 = require("./apiFootballFetch");
const aiBrief_1 = require("./aiBrief");
const indexNow_1 = require("./indexNow");
const matchRecap_1 = require("./matchRecap");
const adminInit_1 = require("./adminInit");
function briefIsInvalid(doc) {
    return !doc.aiBrief || doc.aiBrief === 'No matches scheduled today.' || doc.aiBrief === 'Unable to generate brief right now.';
}
exports.anthropicApiKey = (0, params_1.defineSecret)('ANTHROPIC_API_KEY');
const db = adminInit_1.getDb;
exports.scheduledMatchFetch = (0, scheduler_1.onSchedule)({ schedule: 'every 1 minutes', secrets: [apiFootballFetch_1.afApiKey, exports.anthropicApiKey], timeoutSeconds: 120 }, async () => {
    var _a, _b, _c, _d, _e, _f;
    const today = new Date().toISOString().slice(0, 10);
    const now = Date.now();
    const ref = db().collection('matchdays').doc(today);
    const snap = await ref.get();
    if (snap.exists) {
        const data = snap.data();
        if (data.nextFetchAfter && data.nextFetchAfter > now) {
            // No brief to write for an empty doc (it would be rewritten every minute).
            if (data.competitions.length > 0 && briefIsInvalid(data)) {
                console.log('[scheduledFetch] doc fresh but brief missing/invalid -- generating');
                const briefResult = await (0, aiBrief_1.generateAiBrief)(data.competitions, data.hasLive, null, 0, exports.anthropicApiKey.value(), data.aiBriefStateHash);
                if (briefResult.brief) {
                    await ref.update({
                        aiBrief: briefResult.brief,
                        aiBriefGeneratedAt: briefResult.generatedAt,
                        aiBriefStateHash: (_a = briefResult.stateHash) !== null && _a !== void 0 ? _a : '',
                    });
                }
            }
            else {
                console.log('[scheduledFetch] skipping -- next fetch not yet due');
            }
            return;
        }
    }
    console.log('[scheduledFetch] fetching ' + today);
    const newDoc = await (0, apiFootballFetch_1.fetchMatchday)(today, apiFootballFetch_1.afApiKey.value());
    let docToWrite = newDoc;
    if (newDoc.hadErrors && newDoc.competitions.length === 0 && snap.exists) {
        const existingDoc = snap.data();
        if (existingDoc.competitions && existingDoc.competitions.length > 0) {
            console.log('[scheduledFetch] rate-limited -- preserving ' + existingDoc.competitions.length + ' existing comps');
            docToWrite = Object.assign(Object.assign({}, newDoc), { competitions: existingDoc.competitions, featured: (_c = (_b = newDoc.featured) !== null && _b !== void 0 ? _b : existingDoc.featured) !== null && _c !== void 0 ? _c : null });
        }
    }
    const existingData = snap.exists ? snap.data() : null;
    const briefResult = await (0, aiBrief_1.generateAiBrief)(docToWrite.competitions, docToWrite.hasLive, existingData && !briefIsInvalid(existingData) ? existingData.aiBrief : null, existingData && !briefIsInvalid(existingData) ? existingData.aiBriefGeneratedAt : 0, exports.anthropicApiKey.value(), existingData === null || existingData === void 0 ? void 0 : existingData.aiBriefStateHash);
    docToWrite = Object.assign(Object.assign({}, docToWrite), { aiBrief: briefResult.brief, aiBriefGeneratedAt: briefResult.generatedAt, aiBriefStateHash: (_d = briefResult.stateHash) !== null && _d !== void 0 ? _d : '' });
    // ── IndexNow: submit newly finished matches (Bing/Yandex/Seznam/Naver) ──
    // A match page's content is final at FT — that's when it's worth telling
    // the participating engines about it. Track what's been pinged per date so
    // each match is submitted exactly once. Fire-and-forget after the doc write.
    const FINISHED = new Set(['FT', 'AET', 'PEN']);
    const prevPinged = (_e = existingData === null || existingData === void 0 ? void 0 : existingData.indexNowPinged) !== null && _e !== void 0 ? _e : [];
    const newlyFinished = docToWrite.competitions
        .flatMap(c => c.matches)
        .filter(m => FINISHED.has(m.status) && !prevPinged.includes(m.id));
    docToWrite = Object.assign(Object.assign({}, docToWrite), { indexNowPinged: [...prevPinged, ...newlyFinished.map(m => m.id)] });
    await ref.set(docToWrite);
    console.log('[scheduledFetch] wrote ' + today + ' hasLive=' + docToWrite.hasLive + ' comps=' + docToWrite.competitions.length + ' brief=' + !!briefResult.brief);
    if (newlyFinished.length > 0) {
        const urls = [
            ...newlyFinished.map(m => (0, indexNow_1.matchUrl)(m, today)),
            // The date page's content changed too (new results on it).
            `https://www.fanaticscores.com/en/${today}`,
            'https://www.fanaticscores.com/en/today',
        ];
        await (0, indexNow_1.pingIndexNow)(urls); // never throws
    }
    // ── AI match recaps: unique indexable prose per finished match ─────────
    // Same trigger as IndexNow (a match newly at FT/AET/PEN) but tracked
    // separately in `recapGenerated`, since a failed recap must retry on a
    // later run while the IndexNow ping shouldn't repeat. Capped per run
    // inside generateMatchRecaps; only successful writes are marked done.
    const prevRecapped = (_f = existingData === null || existingData === void 0 ? void 0 : existingData.recapGenerated) !== null && _f !== void 0 ? _f : [];
    const recapPairs = docToWrite.competitions.flatMap(c => c.matches
        .filter(m => FINISHED.has(m.status) && !prevRecapped.includes(m.id))
        .map(m => ({ comp: c, match: m })));
    if (recapPairs.length > 0) {
        const recapped = await (0, matchRecap_1.generateMatchRecaps)(recapPairs, today, apiFootballFetch_1.afApiKey.value(), exports.anthropicApiKey.value());
        if (recapped.length > 0) {
            await ref.update({ recapGenerated: [...prevRecapped, ...recapped] });
        }
    }
});
//# sourceMappingURL=scheduledFetch.js.map