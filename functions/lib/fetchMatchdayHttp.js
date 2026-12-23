"use strict";
/**
 * HTTP Cloud Function: builds a missing or outdated date page on request.
 *
 * Uses only data already stored in Firestore (see fd.ts). It never calls an
 * external API, so public traffic cannot use up any quota.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchMatchdayHttp = void 0;
const https_1 = require("firebase-functions/v2/https");
const adminInit_1 = require("./adminInit");
const fd_1 = require("./fd");
exports.fetchMatchdayHttp = (0, https_1.onRequest)({ cors: true, timeoutSeconds: 60 }, async (req, res) => {
    var _a;
    const date = String((_a = req.query.date) !== null && _a !== void 0 ? _a : '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
        res.status(400).json({ error: 'date param required (YYYY-MM-DD)' });
        return;
    }
    try {
        const snap = await (0, adminInit_1.getDb)().collection('matchdays').doc(date).get();
        const doc = snap.data();
        // Today belongs to the scheduler, which has fresher data.
        const isToday = date === new Date().toISOString().slice(0, 10);
        if (doc && (isToday || doc.nextFetchAfter > Date.now())) {
            res.json({ cached: true });
            return;
        }
        res.json({ cached: false, built: await (0, fd_1.buildDay)(date) });
    }
    catch (err) {
        console.error('[fetchMatchdayHttp] error', err);
        res.status(500).json({ error: 'build failed' });
    }
});
//# sourceMappingURL=fetchMatchdayHttp.js.map