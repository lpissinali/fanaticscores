/**
 * Server-side API configuration.
 * These functions run in Next.js Server Components / Route Handlers only.
 * The AF_API_KEY is never sent to the browser.
 */

import { cache as reactCache } from 'react';
import { readCachedAF, writeCachedAF } from './sharedCache';
import { recordUpstreamCall, isDailyBudgetExhausted } from './dailyBudget';

export const AF_BASE = 'https://v3.football.api-sports.io';

const AF_CACHE_TTL_SECONDS = 12 * 3600; // free-tier default (was 1 h)

/**
 * Long read-freshness windows for data that changes slowly or never. These
 * matter because Googlebot legitimately re-crawls thousands of team/match
 * pages a day: with the default hour-long window every re-crawl re-burns the
 * full upstream fan-out, while with these windows a re-crawl is a Firestore
 * read. (Writes always refresh the same shared cache entry, so different
 * callers can read the same endpoint at different freshness needs.)
 */
/**
 * SURVIVAL-MODE TTLs (2026-10). On the free tier (100 req/day, see
 * dailyBudget.ts) every upstream call is precious, so these windows are set
 * to "archive" lengths rather than "live site" lengths. The key insight: a
 * FINISHED match is immutable — re-fetching it can only ever return the same
 * bytes — so caching it for a month costs nothing in accuracy. Live windows
 * stay short enough to be useful but no longer pretend to be real-time.
 */
export const AF_STABLE_TTL_SECONDS = 30 * 24 * 3600; // immutable: team identity, finished matches
export const AF_SLOW_TTL_SECONDS = 7 * 24 * 3600;    // slow-moving: squads, head-to-head history
export const AF_TEAM_FIXTURES_TTL_SECONDS = 24 * 3600; // a team's recent/upcoming fixture lists

/**
 * "Hot" window (PitaCopa-style adaptive freshness): used for standings and
 * top scorers of a competition that currently has a match live / just
 * finished / about to start. Those tables only actually change at full time,
 * so 5 minutes is fresh enough while costing ~12 calls/hour per endpoint at
 * worst — the fixtures rail itself uses AF_LIVE_TTL_SECONDS for live scores.
 */
export const AF_HOT_TTL_SECONDS = 30 * 60; // 30 min (was 5) — free-tier posture

/**
 * Default TTL for top-scorers endpoints between match days. Scorer tables
 * only change when matches finish, and the hot path already overrides this
 * with AF_HOT_TTL_SECONDS (5 min) during a competition's live/kickoff window
 * — so between rounds a 6-hour window is plenty. (Was 15 min, which let an
 * idle competition page being crawled all day burn ~90 scorer calls/day.)
 */
export const AF_SCORERS_TTL_SECONDS = 7 * 24 * 3600; // free-tier: scorer tables are a nice-to-have

/**
 * Short TTL for endpoints backing in-progress matches (fixture status, live
 * stats). Live viewers want near-real-time updates, so once matchDetails.ts
 * has confirmed a match is actually live, it re-checks these endpoints
 * against this much shorter freshness window instead of the default hour.
 */
export const AF_LIVE_TTL_SECONDS = 15 * 60; // 15 min (was 2) — free-tier posture

export function afHeaders(): HeadersInit {
  const key = process.env.AF_API_KEY ?? '';
  if (!key) console.warn('[serverApi] AF_API_KEY is not set');
  return { 'x-apisports-key': key };
}

export function hasBodyErrors(errors: unknown): boolean {
  if (!errors) return false;
  if (Array.isArray(errors)) return errors.length > 0;
  if (typeof errors === 'object') return Object.keys(errors as object).length > 0;
  return false;
}

/**
 * Fetch from api-football, going through the Firestore-backed shared cache
 * first (see ./sharedCache). This makes "cache for an hour" actually mean
 * one real upstream call per hour per endpoint *across the whole fleet* of
 * App Hosting instances — not once per instance, which is what Next's
 * built-in in-memory fetch cache effectively gives us under bursty/scaled
 * traffic (and which was burning through our daily api-football quota).
 *
 * `ttlSeconds` controls how fresh a cached copy must be to serve from the
 * shared cache (defaults to the standard hour-long window). Pass a shorter
 * value — e.g. AF_LIVE_TTL_SECONDS — for endpoints where the caller has
 * already confirmed the underlying data changes quickly (live matches).
 * Note this only affects *read* freshness checks; every successful, error-free
 * response is still written back to the same cache entry with a fresh
 * timestamp, so short- and long-TTL callers transparently share one record.
 *
 * IMPORTANT — the upstream fetch is `cache: 'no-store'`, NOT Next-cached.
 * The previous version used `next: { revalidate: 3600 }` on the inner fetch,
 * which broke freshness in two ways on warm instances:
 *   1. When Firestore said "stale", the per-instance Next data cache could
 *      return an hour-old body without ever hitting upstream — and that stale
 *      body was then re-written to Firestore with a FRESH timestamp. Under
 *      continuous traffic the same stale standings got re-stamped every hour,
 *      so they never updated (visible on /en/competition/WC during the World
 *      Cup opener).
 *   2. The live 120s re-check hit the same URL whose per-instance entry was
 *      created pre-match with the 1-hour window → live scores froze for up
 *      to an hour on warm instances.
 * Per-request deduplication (generateMetadata + page sharing one fetch) is
 * provided by React cache() below instead — that was the only real value the
 * per-instance data cache added.
 *
 * Retries with exponential back-off on 429, same as before.
 */
type AFCoreResult = { status: number; body: string; source: 'shared-hit' | 'shared-stale' | 'budget-exhausted' | 'upstream' };

/**
 * The raw upstream fetch + cache-write loop, factored out of fetchAFCore so it
 * can be shared by concurrent callers via the single-flight map below. Retries
 * with exponential back-off on 429; records every real network attempt against
 * the daily budget; writes only well-formed, error-free bodies to the cache.
 */
/**
 * Coarse endpoint category for a raw api-football path, so the upstream-call
 * log lines can be aggregated in Cloud Logging to see what's actually spending
 * the daily budget. Temporary diagnostic — safe to keep, cheap to remove.
 */
function afUpstreamCategory(path: string): string {
  if (path.startsWith('/fixtures/events'))      return 'events';
  if (path.startsWith('/fixtures/statistics'))  return 'stats';
  if (path.startsWith('/fixtures/headtohead'))  return 'h2h';
  if (path.startsWith('/fixtures?id='))         return 'fixture-detail';
  if (path.startsWith('/fixtures'))             return 'fixtures-list';
  if (path.startsWith('/standings'))            return 'standings';
  if (path.startsWith('/players/topscorers'))   return 'topscorers';
  if (path.startsWith('/players'))              return 'players';
  if (path.startsWith('/teams'))                return 'teams';
  if (path.startsWith('/leagues'))              return 'leagues';
  return 'other';
}

async function fetchUpstream(path: string, retries: number, delayMs: number): Promise<AFCoreResult> {
  for (;;) {
    // Every real network attempt counts against api-football's daily quota
    // (including retries and error responses), so record it as such.
    recordUpstreamCall();
    // Diagnostic: which endpoint categories are actually hitting upstream.
    // Aggregate in Cloud Logging: jsonPayload/textPayload contains "[af-upstream]".
    console.log(`[af-upstream] ${afUpstreamCategory(path)} ${path}`);

    const res = await fetch(`${AF_BASE}${path}`, {
      headers: afHeaders(),
      cache: 'no-store',
    });

    if (res.status === 429 && retries > 0) {
      retries -= 1;
      await new Promise(r => setTimeout(r, delayMs));
      delayMs *= 2;
      continue;
    }

    const body = await res.text();
    if (res.ok) {
      let shouldCache = false;
      try {
        const parsed = JSON.parse(body) as { errors?: unknown };
        // Don't cache error bodies (bad/expired key, daily quota exhausted,
        // plan restrictions, etc.) — api-football returns these with HTTP 200,
        // and freezing them into the shared cache for an hour would mean every
        // instance keeps serving "quota exceeded" long after it actually clears.
        shouldCache = !hasBodyErrors(parsed.errors);
      } catch {
        // Non-JSON body — don't cache it.
      }
      if (shouldCache) void writeCachedAF(path, res.status, body);
    }
    return { status: res.status, body, source: 'upstream' };
  }
}

/**
 * Single-flight map: coalesces concurrent identical upstream fetches happening
 * on the SAME instance. React cache() (below) only dedupes within a single
 * request; this dedupes across concurrent requests — so a burst of crawler /
 * user hits on the same uncached endpoint (e.g. many requests warming the World
 * Cup competition page at a tournament kickoff) makes one upstream call per
 * instance instead of one per request. Keyed by the full freshness signature so
 * a live-TTL caller never piggybacks on a stable-TTL caller's staler read.
 */
const inFlight = new Map<string, Promise<AFCoreResult>>();

/**
 * Per-instance cooldown set when api-football ITSELF reports its daily/rate
 * quota exhausted (errors.requests / errors.rateLimit in a 200 body). Our own
 * 6,800 breaker only bounds OUR spend — the real 7,500 is shared with the
 * scheduler and PitaCopa, so upstream can be exhausted while our counter still
 * has headroom. Without this, every render keeps firing upstream calls that
 * return (billed!) error bodies. During the cooldown fetchAFCore behaves
 * exactly like a budget lockout: serve stale at any age, no upstream calls.
 */
const UPSTREAM_QUOTA_COOLDOWN_MS = 10 * 60_000;
let upstreamQuotaBlockUntil = 0;

/** True when an api-football error body is a quota/rate error (NOT a plan /
 *  bad-params error — those are per-request and must stay visible to callers,
 *  e.g. the standings season loop relies on seeing plan errors). */
function isQuotaErrorBody(errors: unknown): boolean {
  if (!errors || typeof errors !== 'object' || Array.isArray(errors)) return false;
  // 'access' = account suspended: every call fails, so stop calling.
  return Object.keys(errors as object).some(k => k === 'requests' || k === 'access' || k.toLowerCase() === 'ratelimit');
}

/**
 * Free-plan restrictions. Seasons after 2024 are refused ("Free plans do not
 * have access to this season, try from 2022 to 2024"), as are the next/last
 * parameters. Such calls can only burn quota, so they are never sent: we serve
 * the cached copy, or a plan error if there is none.
 * PAID PLAN: set FREE_PLAN to false.
 */
const FREE_PLAN: boolean = true;
const FREE_PLAN_MAX_SEASON = 2024;

/**
 * api-football is switched off: the account is suspended, and current data now
 * comes from football-data.org (see fdData.ts). fetchAF() still serves the
 * archive from the shared cache. Set to true only with an active account.
 */
const API_FOOTBALL_ENABLED: boolean = false;

function isRefusedByFreePlan(path: string): boolean {
  if (!API_FOOTBALL_ENABLED) return true;
  if (!FREE_PLAN) return false;
  const q = new URLSearchParams(path.split('?')[1] ?? '');
  return q.has('next') || q.has('last') || Number(q.get('season') ?? 0) > FREE_PLAN_MAX_SEASON;
}

const fetchAFCore = reactCache(async (
  path: string,
  ttlSeconds: number,
  retries: number,
  delayMs: number,
): Promise<AFCoreResult> => {
  const cached = await readCachedAF(path, ttlSeconds);
  if (cached) return { status: cached.status, body: cached.body, source: 'shared-hit' };

  if (isRefusedByFreePlan(path)) {
    const stale = await readCachedAF(path, Number.POSITIVE_INFINITY);
    if (stale) return { status: stale.status, body: stale.body, source: 'shared-stale' };
    return { status: 200, body: '{"errors":{"plan":"not available on the free plan"},"response":[]}', source: 'budget-exhausted' };
  }

  // Hard daily ceiling on the shared api-football quota (or an active upstream
  // quota cooldown, see above). When either trips we must not call upstream —
  // but returning an error here makes detail pages render 404, which tells
  // Googlebot the URLs are gone and de-indexes them. Instead serve the last
  // cached copy at ANY age (stale-while-exhausted); only an endpoint that has
  // never been cached fails. This preserves the upstream ceiling (no
  // fetchUpstream call → recordUpstreamCall never runs) while keeping the
  // crawlable result pages alive through a quota lockout.
  if (Date.now() < upstreamQuotaBlockUntil || await isDailyBudgetExhausted()) {
    const stale = await readCachedAF(path, Number.POSITIVE_INFINITY);
    if (stale) return { status: stale.status, body: stale.body, source: 'shared-stale' };
    return { status: 503, body: '{"errors":{"budget":"daily upstream budget exhausted"}}', source: 'budget-exhausted' };
  }

  const key = `${path}|${ttlSeconds}|${retries}|${delayMs}`;
  let result: AFCoreResult;
  const existing = inFlight.get(key);
  if (existing) {
    result = await existing;
  } else {
    const p = fetchUpstream(path, retries, delayMs);
    inFlight.set(key, p);
    try {
      result = await p;
    } finally {
      inFlight.delete(key);
    }
  }

  // Stale-on-error: upstream failed (HTTP error, or api-football's HTTP-200-
  // with-errors body — e.g. the REAL shared quota exhausted upstream even
  // though our own breaker hasn't tripped). Error bodies are never cached, so
  // without this every fetcher sees "no data" and pages render 404/empty
  // despite the shared cache holding a perfectly good stale copy. Serve that
  // instead; endpoints that never succeeded still return the error unchanged
  // (so per-request plan/param errors keep reaching their callers).
  if (result.source === 'upstream') {
    let bad = result.status < 200 || result.status >= 300;
    if (!bad) {
      try {
        const parsed = JSON.parse(result.body) as { errors?: unknown };
        bad = hasBodyErrors(parsed.errors);
        if (bad && isQuotaErrorBody(parsed.errors)) {
          upstreamQuotaBlockUntil = Date.now() + UPSTREAM_QUOTA_COOLDOWN_MS;
          console.warn(`[fetchAF] upstream quota error — cooling down upstream calls for ${UPSTREAM_QUOTA_COOLDOWN_MS / 60_000} min (this instance)`);
        }
      } catch {
        bad = true; // non-JSON body — treat as an upstream failure
      }
    }
    if (bad) {
      const stale = await readCachedAF(path, Number.POSITIVE_INFINITY);
      if (stale) return { status: stale.status, body: stale.body, source: 'shared-stale' };
    }
  }
  return result;
});

export async function fetchAF(
  path: string,
  ttlSeconds: number = AF_CACHE_TTL_SECONDS,
  retries = 2,
  delayMs = 3000,
): Promise<Response> {
  // Memoized core returns plain data (a Response body can only be consumed
  // once, so the memo must not hand the same Response to two callers).
  const r = await fetchAFCore(path, ttlSeconds, retries, delayMs);
  return new Response(r.body, {
    status: r.status,
    headers: { 'content-type': 'application/json', 'x-af-cache': r.source },
  });
}

/** Derive api-football season year from current date (European calendar). */
export function currentSeason(): number {
  const now = new Date();
  return now.getMonth() < 6 ? now.getFullYear() - 1 : now.getFullYear();
}

export const COMP_CODE_TO_LEAGUE_ID: Record<string, number> = {
  WC:   1,   CWC: 15,  EURO: 4,  CA:   9,  AFCN: 6,  UNL: 5,
  CL:   2,   EL:  3,   UECL: 848,
  LIBT: 13,  CSUD: 11,
  PL:   39,  PD:  140, SA:  135, BL1:  78, FL1:  61,
  DED:  88,  PPL: 94,  SPL: 179, JPL: 144, TSL: 203, SAPL: 307,
  ELC:  40,  SD:  141, SB:  136, BL2:  79, FL2:  62,
  BSA:  71,  ARG: 128, MX:  262, MLS: 253, COL: 239, CHI: 265,
  J1:   98,  CSL: 169,
  FAC:  45,  LCC:  48, CDR: 143, DFB:  81, CI:  137, CDF:  66,
  ACL:  17,  ACL2: 18, CAFCL: 12, CCL: 16, GOLD: 22, ASIAN: 7, CNL: 536, USC: 531, CDB: 73,
};

export const LEAGUE_ID_TO_CODE: Record<number, string> = Object.fromEntries(
  Object.entries(COMP_CODE_TO_LEAGUE_ID).map(([k, v]) => [v, k])
);

export const CUP_CODES = new Set([
  'WC', 'CWC', 'EURO', 'CA', 'AFCN', 'UNL',
  'CL', 'EL', 'UECL', 'LIBT', 'CSUD',
  'FAC', 'LCC', 'CDR', 'DFB', 'CI', 'CDF',
  'ACL', 'ACL2', 'CAFCL', 'CCL', 'GOLD', 'ASIAN', 'CNL', 'USC', 'CDB',
]);
