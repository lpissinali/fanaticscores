"use strict";
/**
 * IndexNow pings — instant URL discovery on Bing / Yandex / Seznam / Naver.
 *
 * Google doesn't use IndexNow, but the participating engines index new match
 * result pages within minutes instead of whenever their crawler next visits —
 * free traffic for a zero-authority domain. The scheduler calls pingIndexNow()
 * after writing a matchday doc, with the URLs of matches that finished since
 * the last ping (tracked per matchday doc in `indexNowPinged`).
 *
 * The key is NOT a secret — the protocol just requires that the same key be
 * served at https://{host}/{key}.txt (see public/<key>.txt in the web repo) to
 * prove domain ownership. One POST can carry up to 10,000 URLs and covers all
 * participating engines via the api.indexnow.org aggregator.
 *
 * Fire-and-forget: a failed ping only delays discovery, so it must never fail
 * the scheduler run.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.INDEXNOW_KEY = void 0;
exports.matchUrl = matchUrl;
exports.pingIndexNow = pingIndexNow;
exports.INDEXNOW_KEY = 'a7f4c9e2b8d1463f9c0e5a2d7b6f8134';
const HOST = 'www.fanaticscores.com';
/** Keep in sync with lib/slugs.ts in the web tier. */
function slugify(name) {
    return name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '') // drop combining marks
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
}
/** Canonical slugged match URL (same shape as lib/slugs.ts matchPath). */
function matchUrl(m, ymd) {
    var _a, _b, _c, _d;
    const home = slugify((_b = (_a = m.home) === null || _a === void 0 ? void 0 : _a.name) !== null && _b !== void 0 ? _b : '');
    const away = slugify((_d = (_c = m.away) === null || _c === void 0 ? void 0 : _c.name) !== null && _d !== void 0 ? _d : '');
    const parts = [home && away ? `${home}-vs-${away}` : home || away, ymd, m.id].filter(Boolean);
    return `https://${HOST}/en/match/${parts.join('-')}`;
}
async function pingIndexNow(urls) {
    if (urls.length === 0)
        return;
    try {
        const res = await fetch('https://api.indexnow.org/indexnow', {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
                host: HOST,
                key: exports.INDEXNOW_KEY,
                keyLocation: `https://${HOST}/${exports.INDEXNOW_KEY}.txt`,
                urlList: urls.slice(0, 10000),
            }),
        });
        // 200 = ok, 202 = accepted (key not verified yet) — both fine.
        console.log(`[indexNow] pinged ${urls.length} url(s) → HTTP ${res.status}`);
    }
    catch (err) {
        console.warn('[indexNow] ping failed (non-fatal):', err instanceof Error ? err.message : err);
    }
}
//# sourceMappingURL=indexNow.js.map