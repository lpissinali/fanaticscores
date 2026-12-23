# api-football usage & caching architecture

_Last updated: 2026-12-23_

This document describes how FanaticScores calls **api-football** (`v3.football.api-sports.io`),
how every call is cached, and **how often each endpoint actually hits upstream in every
situation** (live match, finished match, idle competition, crawler re-visit, etc.).

If you're picking this project back up, read this first — it's the map of where the
api-football quota goes.

> 📝 **Keep this doc current.** Any change to the values, behavior, or call graph documented
> here — TTL constants, `DAILY_LIMIT`, the per-IP `LIMIT`, how a page fetches data, the
> scheduler cadence, the cache layers — must be reflected here **in the same change**.
> Update the changelog (§9) and the "Last updated" date above when you do.

---

## 0. Current data source: football-data.org (since 2026-12-23), read this first

api-football suspended the account, so **football-data.org (free plan) is the live source**
for CL, PL, PD, SA, BL1, FL1, DED, PPL, ELC and BSA. Everything below §0 describes
api-football, which now only serves **archived** data from `afCache`/`compAgg`
(`API_FOOTBALL_ENABLED = false` in `config.ts`: `fetchAF()` never goes upstream).

- **Only the scheduler calls the API** (`functions/src/fd.ts`), max 5 calls/run against a limit
  of 10/minute. Pages and public endpoints read Firestore only, so traffic can't affect usage.
- Today: 1 call every 5 min around live matches, 30 min otherwise. Each competition
  (matches, table, scorers): hourly. Squads: daily. Failed calls retry after 10 min.
- Collections: `fdMatches/{code}` (season), `fdComps/{code}`, `fdTeams/{code}`, `fdMeta/sync`.
  `matchdays/{date}` is built from `fdMatches`; past two and next seven days are rebuilt hourly.
  Dates from 2026-08-21 were backfilled once (`fdMeta/sync.backfilled`; delete it to repeat).
- Web reads go through `fdData.ts` (5-min memory cache per instance).
- **Ids:** football-data.org ids carry an `fd` prefix (`/en/team/arsenal-fd57`); plain numbers are
  archived api-football pages. `lib/teamIdMap.ts` redirects old team pages to current ones.
- Free plan has no goalscorers, cards, lineups or match stats. `fullTime` includes shootout
  goals, which `toStoredMatch` subtracts.
- **Optional extras:** `API_FOOTBALL_EXTRAS` in `scheduledFetch.ts` adds other competitions'
  daily scores from api-football (max 24 calls/day) if that account is ever reactivated.

---

## 1. The quota model (why all of this exists)

> ### ⚠️ SURVIVAL MODE (2026-10) — read this first
> The paid api-football plan expired. We are on the **free tier: 100 requests/day, total**
> (was 7,500). PitaCopa is dormant post-World-Cup and needs none of it, so all 100 are ours.
> Two orders of magnitude less quota changes the *product*, not just the tuning:
> **FanaticScores is now a results/archive site, not a live-scores site.** Scores lag by up
> to ~30 minutes. Everything below reflects that posture; the "restore" notes say what to
> put back if a paid plan returns.

- **One api-football key**, shared with **PitaCopa** (currently dormant).
- Plan quota: **100 requests/day** (free tier), resets at **00:00 UTC**.
- Split: **~20–25/day to the scheduler** (§6 — it bypasses the counter and is the one thing
  that must keep working), **hard cap 30/day to the web tier**
  (**`DAILY_LIMIT = 30`**, `dailyBudget.ts`), rest is safety margin.
- At this size the daily breaker is **normal operation, not an emergency** — the site is
  designed to serve nearly everything from the shared Firestore cache, with
  stale-while-exhausted keeping pages at 200 rather than 404.

When the web tier crosses `DAILY_LIMIT` in a UTC day, `fetchAF()` stops calling upstream and
instead **serves the last cached copy of each endpoint at any age** (stale-while-
exhausted) until the next reset — so already-crawled detail pages keep returning 200
for Googlebot rather than 404ing (a 404 would de-index them). Only a detail page whose
endpoints were **never** cached fails. The date/`today` pages keep working regardless
(they read Firestore, not upstream — see §5).

The original 404 incident (2026-06-15) was the daily counter hitting 6,801/6,800. The
counter lives in Firestore at **`afDaily/{YYYY-MM-DD}`** and can be manually reset to 0.

---

## 2. The call path: layers a request passes through

Every upstream call goes through `fetchAF()` in **`config.ts`**, which stacks four
protections. In order:

1. **Per-IP rate limit** (`rateLimit.ts`) — guards detail pages *before* any quota is
   spent. `LIMIT = 1000` distinct detail-page requests per IP per hour, Firestore-backed
   (`rateLimits` collection), fail-open. Over-limit looks identical to "not found" → 404.
2. **Daily budget breaker** (`dailyBudget.ts`) — fleet-wide counter `afDaily/{date}`,
   memoized 60 s per instance, fail-open. Checked inside `fetchAF` (not the page
   fetchers): over `DAILY_LIMIT`, `fetchAF` skips the upstream call and returns the
   stale cached body if one exists (`source: 'shared-stale'`), else a 503
   (`source: 'budget-exhausted'`). So a lockout degrades to stale data, not 404s.
3. **Shared Firestore cache** (`sharedCache.ts`) — collection `afCache`, doc id =
   `base64url(path)`. Makes "cache for TTL" mean **one upstream call per TTL window across
   the entire Cloud Run fleet**, not once per instance. Only well-formed, error-free
   bodies are cached (so a transient quota/auth error isn't frozen in for an hour).
4. **In-request + in-flight dedup** (`config.ts`):
   - `React.cache()` — dedupes identical calls **within a single request**
     (e.g. `generateMetadata` + the page body sharing one fetch).
   - **single-flight map** — dedupes identical calls **across concurrent requests on the
     same instance**, keyed by `path|ttl|retries|delay`. Stops a burst (crawler spike,
     tournament kickoff) from firing N upstream calls for the same uncached endpoint.

Upstream fetch itself is `cache: 'no-store'` (NOT Next's data cache — that broke freshness
on warm instances; see the long comment in `config.ts`). Retries 429 twice with
exponential back-off; **every network attempt (incl. retries/errors) increments the daily
budget**, because api-football bills them.

**Stale-on-error (2026-07-02):** when upstream itself fails — an HTTP error, or
api-football's HTTP-200-with-`errors` body (e.g. the REAL 7,500 quota exhausted upstream
while our own 6,800 breaker still has headroom) — `fetchAF` serves the last cached copy at
any age instead of surfacing the error, so pages degrade to stale data rather than
404/empty. A quota-type error body (`errors.requests` / `errors.rateLimit`) additionally
arms a **10-min per-instance cooldown** during which fetchAF behaves exactly like a budget
lockout (no upstream calls at all — they'd just be billed error responses). Per-request
plan/param errors are NOT masked when nothing was ever cached for the path, so the
standings season-loop's plan-error detection still works.

---

## 3. TTL tiers (defined in `config.ts`)

Survival-mode ("archive") values. The load-bearing idea: **a finished match is immutable**,
so caching it for a month costs nothing in accuracy and saves every re-crawl a call.

| Constant | Value (was) | Used for |
|---|---|---|
| `AF_STABLE_TTL_SECONDS` | **30 days** (7 d) | Finished matches, team identity, H2H history, finished-match stats/events, `/leagues?id` |
| `AF_SLOW_TTL_SECONDS` | **7 days** (24 h) | Squads |
| `AF_TEAM_FIXTURES_TTL_SECONDS` | **24 h** (6 h) | Team & competition fixture lists (`next`/`last`) |
| `AF_CACHE_TTL_SECONDS` (default) | **12 h** (1 h) | Anything that doesn't pass an explicit TTL |
| `AF_SCORERS_TTL_SECONDS` | **7 days** (6 h) | Top scorers — a nice-to-have on the free tier |
| `AF_HOT_TTL_SECONDS` | **30 min** (5 min) | Standings/scorers of a competition with a live / imminent / just-finished match |
| `AF_LIVE_TTL_SECONDS` | **15 min** (2 min) | In-progress fixture status, live stats, live-match events |

The read TTL only controls **how fresh a cached copy must be to be served**. Writes always
re-stamp the same cache entry, so a 7-day reader and a 2-min reader transparently share one
record — a live re-check just forces a refetch when the stored copy is older than 2 min.

---

## 4. Per-page upstream cost (cold cache miss → warm re-visit)

"Cold" = nothing in the shared cache. "Warm" = within TTL → Firestore reads only, **0
upstream**. Crawler re-visits of finished content are almost always warm.

| Page | Endpoints (cold) | Cold calls | Warm |
|---|---|---|---|
| `/en/today`, `/en/[date]` | none — reads `matchdays/{date}` Firestore doc (§5) | **0** | 0 |
| `/en/team/[id]` | `/teams?id` + `/players/squads?team` + `/fixtures?team&last=6` + `&next=5` | **4** | 0 |
| `/en/match/[id]` | `/fixtures?id` + `/fixtures/statistics` + `/fixtures/headtohead` + `/standings`¹ (+ related fixtures²) | **4–6** | 0 |
| `/en/competition/[code]` — single group (PL, CL…) | `/leagues?id` + `/standings`¹ + `/fixtures next=5` + `/fixtures last=5` + `/players/topscorers` | **~5** (+up to 4 when hot) | 0–4 |
| `/en/competition/[code]` — multi-group (WC, EURO…) | **materialized `compAgg/{code}` doc** (see §4b); on doc expiry only: `/leagues?id` + `/standings` + one full-season `/fixtures?league&season` + **one `/fixtures/events` per finished/live match** | **0** while doc fresh; **~3 + N** per recompute | 0 |
| OG image (each detail page) | lightweight — see §4a | **1–2** | 0 |

¹ `fetchStandings` tries the current + two recent seasons, and **negative-caches** an empty
result for 1 h so empty competitions don't re-loop every render (see §7).
² Related fixtures (`/fixtures?league&season&next=10` + `last=10`, 2 calls) only when the
match page needs the "More in [competition]" rail.

### 4b. Materialized multi-group aggregation — `compAgg.ts` (2026-07-02)

Multi-group competitions (WC, EURO, CWC…) rebuild standings + scorers from the
full season fixture list plus one `/fixtures/events` call per played match. That
fan-out used to re-run **on every render** with no cross-instance stampede
protection. Now the final computed `CompetitionDetailData` is stored in one
Firestore doc per competition (**`compAgg/{code}`**):

- `fetchCompetitionDetail` serves the doc while fresh → a render is **one
  Firestore read, zero upstream calls, zero afCache reads**.
- Freshness mirrors the adaptive windows: **2 min** when hot (live / imminent /
  just finished — a doc written idle flips to hot automatically once its
  recorded next kickoff is <30 min away), **1 h** idle.
- On expiry, one request recomputes through the normal per-endpoint cached path
  and rewrites the doc (fire-and-forget). Only multi-group comps write docs;
  single-group comps miss the read (1 cheap Firestore get) and use the normal path.

### 4a. OpenGraph images (`opengraph-image.tsx`) — `ogData.ts`

Each detail page's OG image renders in its **own request**, separate from the page. It used
to re-run the *full* detail fetcher (a second full fan-out just to draw a card). Now it uses
the minimal fetchers in `ogData.ts`:

- **Match OG** → `fetchMatchOG`: 1 call (`/fixtures?id`). Re-reads at live TTL if in-play.
- **Team OG** → `fetchTeamOG`: 1 call (`/teams?id`). (No squad/fixtures → no competitions row.)
- **Competition OG** → `fetchCompetitionOG`: 2 calls (`/leagues` + one `/standings` for top 3).
  Previously triggered the entire multi-group recompute — dozens of calls on a WC OG.

All share the same Firestore cache, rate limiter and budget guard as the page, so a warm OG
request is just Firestore reads.

---

## 5. Date / `today` pages have ZERO upstream cost

`/en/today` and `/en/[date]` do **not** call api-football. They read the
`matchdays/{date}` Firestore document via `matchdayDoc.ts` (Admin SDK, server-only). That
document is written by the scheduler Cloud Function (§6). This is the single most important
decoupling: the highest-traffic pages cost no quota and stay up even when the budget trips.

`/en/[date]` uses `revalidate = 60`; `/en/today` is `force-dynamic`.

---

## 6. The scheduler (`functions/src/scheduledFetch.ts`)

- Cloud Function, **runs every 1 minute** via Cloud Scheduler (the invocation is free; the
  self-throttle decides whether it actually calls api-football).
- Self-throttles using `nextFetchAfter` stored in the matchday doc (`calcNextFetch` in
  `apiFootballFetch.ts`) — **survival-mode cadence**:
  - today, **has live or near-kickoff → every 30 min** (was 5 min)
  - today, no live → every 3 h (was 30 min)
  - future date → every 12 h (was 2 h) · past date → every 24 h (3 h on error)
- Each fetch is **one** `/fixtures?date=YYYY-MM-DD&timezone=UTC` call (all leagues at once),
  then writes the matchday doc + an AI brief (Claude Haiku, rate-limited to 5 min).
- **AI match recaps (`functions/src/matchRecap.ts`):** when a match newly flips to
  FT/AET/PEN, the scheduler generates a short factual recap (Haiku) and writes it to
  `matchRecaps/{matchId}`, once ever, capped at 8/run (`recapGenerated` tracking in the
  matchday doc; failures retry). The match page renders it ("Match Report") and uses it as
  the meta description — unique indexable prose per match, which is the main SEO asset.
  **Survival mode: `USE_EVENTS = false`** — the per-match `/fixtures/events` call is
  skipped, so recaps cost **zero api-football quota** (Haiku tokens only) and are written
  from the matchday doc's facts alone. Thinner prose, still unique; the prompt forbids
  mentioning goalscorers/play it can't know. Set `USE_EVENTS = true` on a paid plan.
- **Effective volume: ~21/day** (~8 h of live windows at 30 min + quiet hours at 3 h).
  Restore point: the old cadence was ~48/day idle, up to ~150 on busy live days.
- **Important:** the scheduler does NOT pass through `fetchAF`, so it does **not** count
  against the 6,800 web budget — but it DOES count against the real 7,500 api-football quota.
  That's what the headroom in §1 protects.

---

## 7. How often each situation actually fetches upstream

Once the shared cache is warm, upstream calls per situation settle to:

- **Finished match page** (bulk of crawler traffic): fixture cached 7 days → re-crawls are
  **~0 upstream**. Only the first crawl of a novel id pays ~4.
- **Live match page**: fixture + stats re-read every **2 min**; league standings every
  **5 min** while the competition is "hot". Events for the match every 2 min.
- **Scheduled / pre-kickoff match**: 1-h window; inside the kickoff window (−30 min to +4 h)
  it's treated as live and flips to the 2-min cadence even before api-football marks it live.
- **Team page**: identity 7 days, squad 24 h, fixture lists 6 h.
- **Idle competition (single group)**: `/leagues` at 7 days, standings + fixtures at 1 h,
  scorers 6 h. An empty competition (no current table) → **negative-cached for 1 h**, so 0 calls.
- **Hot competition (single group)**: fixtures + standings re-read at 5 min, scorers 5 min.
- **Hot multi-group (WC/EURO)**: renders serve the `compAgg/{code}` doc (0 upstream);
  the fleet recomputes at most every 2 min — season list at live TTL, standings 5 min,
  each finished match's events cached 7 days (paid once), live matches' events 2 min.
- **Date / today pages**: always **0 upstream** (Firestore matchday doc).
- **OG images**: 1–2 cheap calls, shared with the page's cache.

---

## 8. Firestore collections used

| Collection | Written by | Purpose |
|---|---|---|
| `afCache` | `sharedCache.ts` | Fleet-wide api-football response cache |
| `afDaily/{date}` | `dailyBudget.ts` | Daily upstream-call counter (reset here to clear a 404 lockout) |
| `rateLimits` | `rateLimit.ts` | Per-IP/hour request counters (TTL-expirable) |
| `matchdays/{date}` | scheduler (`functions/`) | Pre-rendered fixtures + AI brief for date/today pages (+ `indexNowPinged` match-id list) |
| `compAgg/{code}` | `compAgg.ts` (web tier) | Materialized multi-group competition aggregation (§4b) |
| `matchRecaps/{matchId}` | scheduler (`functions/src/matchRecap.ts`) | Per-match AI recap; match page reads via `lib/serverApi/matchRecap.ts` (§6) |

---

## 9. Changelog of quota optimizations

- **2026-12-23 (b)**: switched to football-data.org (§0). `fetchMatchdayHttp` now builds dates from
  stored data and calls no API; `onDemandBudget.ts`, `afProxy` and `fdProxy` were removed.

- **2026-12-23 — account suspended; unmetered paths closed.** The api-football account was
  found suspended (`errors.access`), with no matchday data since 2026-10-25. Two functions
  spent quota outside every budget: `fetchMatchdayHttp` refetched empty dates on each visit,
  and `afProxy` was an open proxy. Fixes:
  - `fetchMatchdayHttp`: respects `nextFetchAfter` for empty docs, only fetches yesterday to
    tomorrow, max **20 calls/day** (`functions/src/onDemandBudget.ts`, `afDaily/{date}.onDemand`,
    fails closed). Worst case overall: scheduler 48 + web 30 + on-demand 20 = **98/day**.
  - `afProxy` **retired**. `/api/af/*` is now an allow-listed route using `fetchAF()`.
  - `fetchAF()` never sends calls the free plan refuses (`season` > 2024, `next`, `last`):
    it serves the cached copy or a plan error. **Paid plan: set `FREE_PLAN = false`** in
    `config.ts`. `errors.access` now arms the 10-min cooldown too.
  - Outdated snapshots are hidden, not shown as current (`lib/freshness.ts`): unplayed or
    >21-day-old in-season tables, and past fixtures with no final result. Match pages take
    the final score from the matchday doc when the cached fixture predates full time.

- **2026-10 — SURVIVAL MODE (free tier, 100 req/day).** Paid plan expired; site repositioned
  as a results/archive rather than live scores. `DAILY_LIMIT` 6,000 → **30**; scheduler
  cadence live 5 min → **30 min**, idle 30 min → **3 h**, future 2 h → **12 h** (~21/day);
  archive TTLs (§3) — stable 7 d → 30 d, slow 24 h → 7 d, team fixtures 6 h → 24 h, default
  1 h → 12 h, scorers 6 h → 7 d, hot 5 min → 30 min, live 2 min → 15 min; recaps no longer
  fetch events (`USE_EVENTS = false`) so they cost 0 quota. Also `minInstances: 1 → 0` and
  `maxInstances: 100 → 10` in `apphosting.yaml` (cost: ~300 CZK/mo → ~20–40).

- **2026-07-03 (b)** — **per-match AI recaps** (§6): scheduler generates a factual 2–3
  sentence recap at FT (1 events call + 1 Haiku call per match, once), stored in
  `matchRecaps/{matchId}`; match page renders it and uses it as the meta description.
  Events pre-warmed into `afCache` as a side effect.
- **2026-07-03** — **crawl TTLs** (`crawler.ts`): bot renders keep the full content but
  read at longer windows — team squads 24h→7d and team fixture lists 6h→24h for bots
  (`fetchTeamDetail({crawl})`), match-page standings skip the hot 5-min override for bots,
  single-group competition pages skip hot re-reads for bots (`fetchCompetitionDetail({crawl})`;
  multi-group ignores the flag so a bot recompute can't write an idle-TTL compAgg doc during
  a live window). **`DAILY_LIMIT` 6,800 → 6,000** to guarantee PitaCopa headroom on WC nights.
  Context: the overnight WC crawl wave (post-slug-migration re-crawl of every match/team URL)
  hit the breaker by ~06:00 UTC (shared quota at 87% by 08:00).
- **2026-07-02 (b)** — **stale-on-upstream-error + 10-min upstream-quota cooldown** in
  `fetchAF` (§2): the real shared 7,500 hitting 100% (observed today, mid-World-Cup) used
  to 404 match pages and empty competition pages because error bodies aren't cached and
  were returned as-is; now those requests serve stale and stop hammering upstream. Also a
  compAgg degradation guard: an empty-fixtures multi-group snapshot is never materialized.
- **2026-07-02** — idle scorers TTL 15 min → **6 h** (`AF_SCORERS_TTL_SECONDS`; hot path
  still 5 min); `/leagues?id` reads at the 7-day stable window (`competitionDetails.ts`,
  `ogData.ts`); **materialized multi-group aggregation** in `compAgg/{code}` Firestore docs
  (§4b) — WC/EURO renders become one Firestore read, closing the cross-instance stampede
  gap from §10. Also (SEO, no quota impact): slugged match/team URLs with 308s from bare
  ids, IndexNow pings from the scheduler, thin-page `noindex` + sitemap date filtering.
- **2026-06-16** — single-flight dedup in `fetchAF` (`config.ts`); standings season-loop
  capped 7→3 seasons + 1-h negative cache for empty tables (`competitionDetails.ts`,
  `matchDetails.ts`); lightweight OG fetchers (`ogData.ts`) so OG images stop re-running the
  full fan-out (WC OG: dozens of calls → 2).
- **2026-06-15** — H2H TTL → 7 days; related fixtures → 6 h; competition fixtures capped at
  5 for all types; per-IP `LIMIT` 300→1000 (Googlebot was tripping it); `[fetchFixture]`
  diagnostic logging. Daily counter manually reset after the 6,801/6,800 lockout.
- Earlier — shared Firestore cache; daily budget breaker; adaptive hot/live TTLs;
  multi-group standings/scorers recompute from fixtures+events; date pages served from
  Firestore.

---

## 10. Known gaps & future levers

- ~~Multi-group competition page has no cross-instance stampede protection.~~
  **Fixed 2026-07-02** via the materialized `compAgg/{code}` doc (§4b) — implemented in the
  web tier (compute-on-expiry + Firestore doc) rather than the scheduler, to avoid porting
  the aggregation logic into `functions/`.
- **Negative caches and single-flight are per-instance, in-memory** — they reset on cold
  start. Fail-safe (a cold instance just does the work once), but not fleet-wide.
- **"Discovered – currently not indexed" pages** (~39: `/en/competition/AFCN`, some date
  pages) render thin/empty when a competition is off-season. **2026-06-16:** evergreen
  `LEAGUE_BLURBS` added in `app/en/competition/[compCode]/page.tsx` for every sitemap
  competition that lacked one. **2026-07-02:** the deferred half is done too — a competition
  page with zero data *and* no blurb now emits `noindex,follow`; past date pages with no
  matches emit `noindex,follow`; and the sitemap only lists date pages whose matchday doc
  actually has fixtures.
- **`DAILY_LIMIT` is set conservatively (6,000) for the World Cup.** After the tournament
  (or once the crawl-TTL savings are confirmed in `[af-upstream]`), it can go back toward
  6,800–7,200 — always leaving real headroom for scheduler + PitaCopa under the 7,500 cap.

---

## 11. Operational notes

- **Billing:** the recurring Google Cloud charge was almost entirely Cloud Run **"Min
  Instance Memory"** — `minInstances: 1` keeping one instance warm to avoid cold-start TTFB
  while the site was being indexed. **Since 2026-10 `minInstances: 0`** (indexing done, no
  human traffic to protect): ~300 CZK/mo → ~20–40. Set back to 1 only if real traffic
  arrives.
- **Clear a quota lockout:** set `afDaily/{today-UTC}.count` to 0 in Firestore.
- **Build/deploy:** `npm run build` then deploy via Firebase App Hosting. Always typecheck
  locally before pushing.
