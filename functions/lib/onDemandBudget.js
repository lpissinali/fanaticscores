"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isDateFetchable = isDateFetchable;
exports.reserveOnDemandCall = reserveOnDemandCall;
/**
 * Guards for the public on-demand endpoint (fetchMatchdayHttp).
 *
 * That endpoint does not go through the web tier's fetchAF()/dailyBudget, so
 * without its own limits any visitor or crawler could spend the shared
 * api-football quota. Free-tier split (100/day): scheduler <=48 + web tier 30
 * + on-demand 20 = 98 worst case.
 */
const adminInit_1 = require("./adminInit");
/** Max on-demand api-football calls per UTC day. */
const ON_DEMAND_DAILY_LIMIT = 20;
/** The free plan only serves /fixtures?date= for dates next to today. */
const FREE_PLAN_DATE_WINDOW_DAYS = 1;
function isDateFetchable(date) {
    const today = Date.parse(new Date().toISOString().slice(0, 10));
    const target = Date.parse(date);
    return Number.isFinite(target)
        && Math.abs(target - today) <= FREE_PLAN_DATE_WINDOW_DAYS * 86400000;
}
/**
 * Atomically reserves one call from today's allowance (afDaily/{date}.onDemand;
 * the web tier uses .count on the same doc). Fails CLOSED: exceeding the quota
 * can get the account suspended, a skipped refresh cannot.
 */
async function reserveOnDemandCall() {
    try {
        const db = (0, adminInit_1.getDb)();
        const ref = db.collection('afDaily').doc(new Date().toISOString().slice(0, 10));
        return await db.runTransaction(async (tx) => {
            var _a, _b;
            const used = (_b = (_a = (await tx.get(ref)).data()) === null || _a === void 0 ? void 0 : _a.onDemand) !== null && _b !== void 0 ? _b : 0;
            if (used >= ON_DEMAND_DAILY_LIMIT)
                return false;
            tx.set(ref, { onDemand: used + 1 }, { merge: true });
            return true;
        });
    }
    catch (err) {
        console.warn('[onDemandBudget] reservation failed, skipping fetch:', err instanceof Error ? err.message : err);
        return false;
    }
}
//# sourceMappingURL=onDemandBudget.js.map