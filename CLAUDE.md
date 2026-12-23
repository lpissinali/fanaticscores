# FanaticScores — project map for agents

Next.js (App Router) live-football-scores site on **Firebase App Hosting** (Cloud Run).
Data comes from **api-football** (`v3.football.api-sports.io`) behind a Firestore-backed
cache, plus a per-minute Cloud Function scheduler.

> ⚠️ **SURVIVAL MODE (2026-10).** The paid api-football plan expired — we are on the
> **free tier: 100 requests/day, total** (PitaCopa is dormant, so all 100 are ours).
> The site is therefore a **results/archive site, not a live-scores site**: scores lag up
> to ~30 min, and nearly everything is served from the Firestore cache. Firebase is also
> trimmed to near-zero (`minInstances: 0`). Most of the server code exists to keep usage
> under the quota.
> **Before changing anything in `lib/serverApi/` or `functions/`, read
> [`lib/serverApi/README.md`](lib/serverApi/README.md)** — it documents the quota model,
> every cache layer, the TTL tiers, and how often each endpoint hits upstream in every
> situation (live match, finished match, idle competition, crawler, OG image…).

## Where things live

| Area | Path | Notes |
|---|---|---|
| api-football fetch + cache + budget + TTLs | `lib/serverApi/config.ts` | `fetchAF()` — the one chokepoint all upstream calls pass through |
| Shared Firestore response cache | `lib/serverApi/sharedCache.ts` | collection `afCache` |
| Daily quota breaker | `lib/serverApi/dailyBudget.ts` | `DAILY_LIMIT = 30` (free tier); counter `afDaily/{date}` |
| On-demand date fetch guard | `functions/src/onDemandBudget.ts` | 20 calls/day, yesterday to tomorrow only; counter `afDaily/{date}.onDemand` |
| Outdated-data rules | `lib/freshness.ts` | hides stale tables/fixtures instead of showing them as current |
| Per-IP rate limit | `lib/serverApi/rateLimit.ts` | `LIMIT = 1000`/IP/hour; collection `rateLimits` |
| Match / team / competition data | `lib/serverApi/matchDetails.ts`, `teamDetails.ts`, `competitionDetails.ts` | page data fetchers |
| Lightweight OG-image data | `lib/serverApi/ogData.ts` | minimal fetchers for `opengraph-image.tsx` routes |
| Materialized WC/EURO aggregation | `lib/serverApi/compAgg.ts` | collection `compAgg` — multi-group comp pages read one doc (README §4b) |
| SEO slug helpers | `lib/slugs.ts` | `matchPath`/`teamPath`/`extractIdFromSlug`; bare-id URLs 308 to slugged form |
| IndexNow pings | `functions/src/indexNow.ts` | key file `public/<key>.txt`; scheduler pings newly finished matches |
| AI match recaps | `functions/src/matchRecap.ts` (write), `lib/serverApi/matchRecap.ts` (read) | collection `matchRecaps` — unique prose per finished match, also the meta description |
| Date/today data (no upstream) | `lib/serverApi/matchdayDoc.ts` | reads `matchdays/{date}` Firestore doc |
| Scheduler (writes matchday docs) | `functions/src/scheduledFetch.ts`, `apiFootballFetch.ts` | runs every 1 min, self-throttled |
| Pages | `app/en/{today,[date],match/[matchId],team/[teamId],competition/[compCode]}/` | detail pages + their `opengraph-image.tsx` |
| Runtime config | `apphosting.yaml` | `minInstances: 0` since 2026-10 (was the recurring GCP charge) |

## Quick facts

- **Date/`today` pages cost 0 api-football quota** — they read Firestore docs the scheduler writes.
- **When the daily budget (30) trips, `fetchAF()` serves stale cache** (any age) instead of calling upstream, so already-crawled detail pages stay up (200) for Googlebot rather than 404ing. Only a page whose endpoints were never cached fails. Date pages stay up regardless.
- **When api-football's REAL quota (7,500, shared) is exhausted upstream**, `fetchAF()` also serves stale (stale-on-error) and arms a 10-min per-instance cooldown so renders stop firing billed error calls. See README §2.
- Caching layers: shared Firestore cache → React per-request memo → per-instance single-flight. See the README.
- **Free plan refuses `season` > 2024 and `next`/`last`**, so `fetchAF()` never sends them. On a paid plan set `FREE_PLAN = false` in `config.ts`.
- To clear a quota lockout: set `afDaily/{today-UTC}.count = 0` in Firestore.

## Conventions

- Build/typecheck locally (`npm run build`) before deploying; deploy via Firebase App Hosting.
- All web upstream calls must go through `fetchAF()` so they're cached, budgeted, and counted. Cloud Functions bypass it, so any function calling api-football needs its own hard cap (exceeding the quota can get the account suspended).
- Don't cache api-football error bodies (they return HTTP 200 with an `errors` field).
- **Keep the docs in sync.** Any change to the behavior, limits, TTLs, cache layers, call
  graph, or scheduler cadence described in [`lib/serverApi/README.md`](lib/serverApi/README.md)
  (or this file) must update that documentation **in the same change** — e.g. editing
  `DAILY_LIMIT`, `LIMIT`, a TTL constant, or how a page fetches data.
- **Keep [`HANDOVER.md`](HANDOVER.md) current — on EVERY change (mandatory).** It is the
  living session/deploy-state doc (distinct from this architecture map). Whenever you edit
  code in a turn, update `HANDOVER.md` in the **same turn**:
  - Add what changed under the correct deploy target (**WEB** = App Hosting git push, or
    **FUNCTIONS** = `firebase deploy --only functions`), so "pending deploy" stays accurate.
  - Record any new gotcha or follow-up; remove items once the user confirms they're deployed/done.
  - The user should never have to ask for this — treat it as part of finishing any change.
  If `HANDOVER.md` is missing, create it (see its own header for structure).
