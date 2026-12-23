# Handover / live state — FanaticScores

> **Living doc — agent-maintained.** Per the convention in [`CLAUDE.md`](CLAUDE.md)
> ("Keep HANDOVER.md current — on EVERY change"), the agent updates this file in the
> same turn as any code change: what changed, under which deploy target, plus new
> gotchas/follow-ups. Items under "Done — pending deploy" move out once the user
> confirms a deploy. It captures session/deploy state only; durable architecture
> (quota model, cache layers, file map, conventions) lives in `CLAUDE.md` and
> [`lib/serverApi/README.md`](lib/serverApi/README.md).

## ⚠️ Deploy state

### 2026-12-23 (b) — Switched to football-data.org — ✅ both deployed and verified live

- **WEB ⏳ PENDING (git push)**: past days hide AI briefs written mid-day or during the outage
  (`usableBrief` in `useMatches.ts`); match header adapts to narrow windows (`MatchPage.module.css`).

First load and backfill finished 09:49 UTC. BL1 and FL1 failed once and loaded on the 10-min retry.
- **WEB (git push)**: `lib/serverApi/fdData.ts` feeds competition, team, match, OG, studio, search,
  Following and sitemap; `fd` ids in URLs; old team pages redirect (`lib/teamIdMap.ts`);
  api-football switched off, archive only; past days leave out matches without a result.
- **FUNCTIONS**: `fd.ts` sync, `fetchMatchdayHttp` uses stored data only, `fdProxy` removed
  (**answer yes to delete**). First load takes ~10 min, then dates since 2026-08-21 are backfilled.
- Tested with real samples against a mock database; `next build` not run in the sandbox.
- Not covered by the free plan: other competitions, goalscorers, cards, match stats.
- `/api/af/*` now only returns archived data.

### 2026-12-23 — API account suspended; quota leaks closed — ✅ both deployed 2026-12-23 (verified)

- **✅ WEB deployed**: `mapDoc(doc, date)` falls back to the page date when a saved LIVE
  match has no `kickoffIso`, so past days no longer show a false LIVE badge.

api-football account is **suspended** (all sports, reason unknown; user to contact support).
No match data since 2026-10-25. Both targets are live, so reactivation can be requested.

**Archive gap:** most matchday docs from 2026-08-21 to 10-24 hold almost no final scores (e.g. 10-17:
2 of 135) because the quota ran out early each day. Results are near-complete up to 2026-08-20 only.

- **WEB (git push)**: date pages drop partial scores and false LIVE badges on past days
  (`mapDoc` in `useMatches.ts`; 2026-10-24 froze mid-day); `/api/af/*` allow-listed via `fetchAF()`; `FREE_PLAN` guard
  and `errors.access` cooldown (`config.ts`); outdated tables/fixtures hidden (`lib/freshness.ts`,
  competition/team/match/following pages); match pages take final scores from matchday docs;
  "Match data is currently unavailable" instead of "No matches scheduled" on errors; footer no
  longer claims per-minute live scores.
- **FUNCTIONS (verified live)**: `fetchMatchdayHttp` capped (20/day,
  yesterday to tomorrow, respects `nextFetchAfter`); empty docs no longer rewritten every minute;
  `afProxy` deleted.
- **Follow-ups**: `functions/src/afProxy.ts` is an empty stub, safe to delete. `fdProxy` is the
  same kind of open proxy (football-data.org key); review or retire it.

### 2026-10 — SURVIVAL MODE (free tier) — FUNCTIONS ✅ deployed 2026-12-23 (verified)

Context: paid api-football plan expired → **free tier, 100 req/day total**. PitaCopa dormant
(WC over), so all 100 are ours. Site is now explicitly a **results/archive site, not live
scores** (scores lag up to ~30 min). Also 3 months live with ~5 total clicks / 2.28k
impressions, so cost is cut to near-zero while traffic strategy is decided.

- **WEB (git push)**
  - `apphosting.yaml`: **`minInstances: 1 → 0`** (~300 CZK/mo → ~20–40; ~94% of the bill was the warm instance), `maxInstances: 100 → 10`.
  - `dailyBudget.ts`: **`DAILY_LIMIT` 6,000 → 30**. The breaker is now normal operation, not an emergency — stale-while-exhausted keeps pages at 200.
  - `config.ts` archive TTLs: stable 7 d→**30 d**, slow 24 h→**7 d**, team fixtures 6 h→**24 h**, default 1 h→**12 h**, scorers 6 h→**7 d**, hot 5 min→**30 min**, live 2 min→**15 min**. (Finished matches are immutable → month-long caching is free accuracy-wise.)
- **FUNCTIONS (`firebase deploy --only functions`)**
  - `apiFootballFetch.ts` `calcNextFetch`: live 5 min→**30 min**, idle 30 min→**3 h**, future 2 h→**12 h**, past-error 30 min→3 h. ≈**21 calls/day**.
  - `matchRecap.ts`: **`USE_EVENTS = false`** → recaps cost **0 api-football quota** (Haiku only), written from matchday-doc facts; prompt now forbids inventing goalscorers/play when it has no events.
- **Restore points if a paid plan returns:** `USE_EVENTS = true`, `DAILY_LIMIT`, the TTL block in `config.ts`, `calcNextFetch`, `minInstances: 1`. All flagged in-code as survival-mode.


- **WEB — ⏳ PENDING (git push).** 2026-07-03 crawl-burn batch (WC nights were eating the whole budget by ~06:00 UTC; shared quota at 87% by 08:00):
  - **Crawl TTLs** (`lib/serverApi/crawler.ts` — shared `isCrawler`, match page's local copy removed): bots get the SAME content at longer read windows. Team pages for bots: squads 24h→7d, fixture lists 6h→24h (`fetchTeamDetail({crawl})`). Match pages for bots: standings skip the hot 5-min override. Single-group competition pages for bots: skip hot re-reads + scorers at idle 6h (`fetchCompetitionDetail({crawl})`; multi-group deliberately ignores the flag so a bot recompute can't stamp an idle-TTL compAgg doc during a live window).
  - **`DAILY_LIMIT` 6,800 → 6,000** (`dailyBudget.ts`) — guarantees ~1,500/day for scheduler + PitaCopa on WC nights. Revisit upward after the tournament.
- **WEB — also pending (same push), 2026-07-03 (b):** match page renders the AI **Match Report** — desktop as a rail card (`RecapCard`, top of the right rail above Match info; rail widened 280→**320px** in `MatchPage.module.css`, match page only), mobile as an inline section (`RecapSection`, no rail there). Recap doubles as meta description + JSON-LD description when present (`lib/serverApi/matchRecap.ts` reader — fail-safe null, page unchanged without it).
- **FUNCTIONS — ⏳ PENDING** (`firebase deploy --only functions`), 2026-07-03 (b): **AI match recaps** (`functions/src/matchRecap.ts`, wired in `scheduledFetch.ts`) — on FT/AET/PEN: 1 `/fixtures/events` call + 1 Haiku call per match (once ever), doc to `matchRecaps/{matchId}`, events pre-warmed into `afCache`, capped 8/run, `recapGenerated` tracking (type in `apiFootballFetch.ts`), failures retry next run.

Previously: everything below deployed & confirmed 2026-07-02 (web push + `firebase deploy --only functions`).

- **✅ WEB deployed 2026-07-02 (evening hotfix)**:
  - **Stale-on-upstream-error + upstream-quota cooldown** (`config.ts`): the real 7,500 quota hit 100% today (WC crawl wave) and, because error bodies aren't cached and were returned as-is, match pages 404'd and competition pages emptied even though stale data existed. `fetchAF` now serves stale (any age) on any upstream failure, and a quota-type error body arms a 10-min per-instance cooldown (no upstream calls, exactly like a budget lockout). README §2 updated.
  - **compAgg degradation guard** (`competitionDetails.ts`): never materialize a multi-group snapshot whose fixture lists are empty (would freeze an empty page for up to 1h during an outage).
- **✅ WEB deployed 2026-07-02** — cost + SEO batch below; slugged URLs confirmed working in prod:
  - **Quota TTLs**: idle top-scorers TTL 15 min → **6 h** (`config.ts` `AF_SCORERS_TTL_SECONDS`; hot path still 5 min). `/leagues?id` now read at the **7-day** stable window (`competitionDetails.ts`, `ogData.ts`).
  - **Materialized WC/EURO aggregation** (`lib/serverApi/compAgg.ts`, new collection **`compAgg/{code}`**): multi-group competition renders serve one Firestore doc (0 upstream, 0 afCache reads) while fresh — 2 min hot / 1 h idle, auto-flips to hot near the recorded next kickoff; recompute-on-expiry rewrites it. Closes the cross-instance stampede gap (README §4b).
  - **Slugged match/team URLs** (`lib/slugs.ts`): canonical forms `/en/match/{home}-vs-{away}-{YYYY-MM-DD}-{id}` and `/en/team/{name}-{id}`. Pages parse the trailing id and **308** any other segment (incl. legacy bare ids) to the canonical; canonicals/OG/JSON-LD updated. All internal link emitters now slugged: match page (team links, standings, related rail), team page (match rows), competition page (standings, leaders, fixtures), HomePage (row/hero clicks — `Match.kickoffIso` passthrough added in `types.ts`/`useMatches.ts`), MatchRow team links, Sidebar following, SearchModal, sitemap. OG-image routes parse slugs too.
  - **Thin-page noindex**: competition pages with zero data AND no `LEAGUE_BLURBS` entry → `noindex,follow`; past date pages with no matchday doc / zero matches → `noindex,follow`.
  - **Sitemap**: team + match entries now slugged; date entries only for the last-30-days dates whose matchday doc actually has fixtures (was a blind 90-day list). **Resubmit sitemap in Search Console after this deploys.**
  - **IndexNow key file** `public/a7f4c9e2b8d1463f9c0e5a2d7b6f8134.txt` (must be live before the functions ping matters).
- **✅ FUNCTIONS deployed 2026-07-02**:
  - **IndexNow pings** (`functions/src/indexNow.ts`, wired in `scheduledFetch.ts`): after writing the matchday doc, newly finished (FT/AET/PEN) matches' slugged URLs + the date page are POSTed to api.indexnow.org; pinged ids tracked per doc in `indexNowPinged` (type added in `apiFootballFetch.ts`). Fire-and-forget, never fails the run.
- Previous batch (memory 1024 revert, stale-fixture guard, `[af-upstream]` log, crawler-lite match pages, AdSense meta) — **✅ deployed, confirmed by user 2026-07-02**; sitemap resubmitted.

(Reminder: `firebase deploy` does NOT deploy the Next.js web app — git push; build locally first, `ignoreBuildErrors` is on.)

## WEB — ✅ DEPLOYED 2026-07-01 (App Hosting push)

**SEO**
- Date/today page H1s → "Football Scores · {date}" / "Today's Football Scores" (+ Yesterday/Tomorrow). Competition `<title>` → "{name} Scores, Results & Standings". (`HomePage.tsx`, `competition/[compCode]/page.tsx`)
- Synced the 9 new competitions into the hardcoded `COMPETITIONS` list in `src/views/competitions/CompetitionsPage.tsx`.
- Deleted orphaned `app/en/competition/[compCode]/CompetitionSearch.tsx`.
- **Sitemap** (`app/sitemap.ts`): hardcoded competitions (~33) + computed date URLs (90 days, zero I/O) + team pages from ~27 comps (standings, `retries=0`) + recent match pages (**30-day** window, batched). Kept deliberately light — past-date matchday docs are sparse, so old match URLs aren't read; those pages are found via internal links from competition/date pages. **Resubmit in Search Console after the hotfix deploy.**

**Penalties / AET / winner feature**
- Types + data flow: `src/lib/types.ts` (`MatchStatus` += 'AET'|'PEN', `winner`, `penalty`), `useMatches.ts` mapDoc, dev fetcher `src/lib/api/footballData.ts`.
- Cards: `MatchRow.tsx` — "AP"/"AET" label, bold winner + dimmed loser, PEN/AET tag on winner. `StatusChip.tsx`, `StudioPage.tsx` finished filter/labels.
- Featured hero (`HomePage.tsx`): clickable → match page; winner emphasis; "Penalties X–Y" line (rendered **below** the score, not inline).
- Match details (`app/en/match/[matchId]/page.tsx` + `lib/serverApi/matchDetails.ts`): AET/PEN chips, "Penalties" row below Half-time (dashes aligned via `1fr/auto/1fr` grid), winner emphasis; **Penalty Shootout folded into the Match Events card** as a divider with the goal-ball glyph (solid = scored, faded = missed).
- Competition page (`competition/[compCode]/page.tsx` + `competitionDetails.ts`): "AP" label, winner bold/dim, pen score stacked **below** the regular score (fixed 54px column stays aligned).
- Share cards (`StudioCard.tsx`): all 4 templates show After Penalties/AET and a "who won" line (`decidedText`).

**Cost / crawl-health**
- `apphosting.yaml`: `memoryMiB` = **1024 (final)**. 512 was tried twice to cut the warm-instance cost and OOM'd both times ("connection termination" — first the heavy sitemap, then under normal load). Abandoned. **Do not drop below 1024** without a real memory profile.
- **Budget lockout no longer 404s**: `config.ts` `fetchAF` serves stale cache (any age) when `DAILY_LIMIT` trips; removed the budget early-return from `matchDetails/competitionDetails/teamDetails` fetchers (kept the per-IP rate limit). Docs updated (`CLAUDE.md`, `lib/serverApi/README.md`, `dailyBudget.ts`).

## FUNCTIONS — ✅ DEPLOYED 2026-07-01 (`firebase deploy --only functions`)

- `apiFootballFetch.ts`: emit distinct `AET`/`PEN` status (was collapsing to FT); write `winner` + `penalty` per match.
- `aiBrief.ts`: knockout/penalty context (stage, shootout winner, "advance/eliminated") + editorial rule so it stops calling a shootout a "draw"; cache reuse fixed to `fresh && unchanged`.
- `captionRewrite.ts`: AET/PEN labels.
- `firebase.json`: added functions `predeploy` build hook.

## Gotchas

- **Two deploy targets** (see top). functions predeploy now auto-builds.
- **Sandbox bash mount is stale/truncated** — its `tsc`/`git` output can't be trusted (it silently cut file tails, producing phantom "unclosed tag / unterminated literal" errors). The Read/Edit file tools are authoritative; local `npm run build` is the real check.
- **Local data mode**: proxy mode (no `NEXT_PUBLIC_FIREBASE_*` in `.env.local`) uses `footballData.ts` and shows the new data immediately; Firestore mode reads the **prod scheduler doc**, so card/brief changes need functions deployed to appear.
- **Past-date matchday docs** are cached ~24h; delete `matchdays/{date}` in Firestore to force a refresh through new code.

## Open / follow-ups

- **After the slug deploy**: resubmit the sitemap again (URLs changed shape); expect a wave of 308s in GSC as Google re-crawls bare-id URLs — that's the migration working, don't panic-validate. Verify `https://www.fanaticscores.com/a7f4c9e2b8d1463f9c0e5a2d7b6f8134.txt` serves the key, then check the first `[indexNow]` log lines after a match finishes.
- **2026-07-03 observed:** breaker tripped ~06:00 UTC after overnight WC crawl wave; detail pages served frozen cache all day (documented degraded mode; today page stayed correct via scheduler path). **2026-07-04: crawl-TTL + 6,000-cap deploy confirmed working — shared usage at ~23% at the same time of day (was 87%), match details updating normally again (user confirmed).**
- **Watch `[af-upstream]` categories** a few days after deploy — `topscorers` and `leagues` volumes should drop sharply (TTL changes), `events`/`fixtures-list` bursts should flatten once `compAgg` docs exist. If the daily count still approaches 6,800, next levers: `lite` for team/competition bot renders (deliberately deferred — scorers/squads are indexable content), or raise `DAILY_LIMIT` toward 7,200.
- Watch **Pages** (Indexed vs "Crawled/Discovered – not indexed") and **Crawl stats** (404/5xx should flatten now that quota-trips serve stale cache instead of 404).
- **Short-term watch:** Cloud Run logs for 503 / "connection termination" (running at 512 MiB again). If any recur, bump `apphosting.yaml` `memoryMiB` back to 1024.
- **Budget root cause FOUND (2026-07-01):** Googlebot crawling the match-page graph — each match page cost fixture + statistics + h2h + standings (~4 calls), and the expanded sitemap gave it far more pages to first-crawl. Burn is concentrated in the overnight/live UTC window per the api-football graph. **Fix applied (pending web deploy):** match pages now cost ~2 calls for crawlers (see above). After deploy, re-check the `[af-upstream]` categories + the daily % — if still tripping, next levers: same `lite` treatment for team/competition pages (skip scorers/h2h for bots), or raise `DAILY_LIMIT` toward 7,200 (needs PitaCopa headroom). Immediate relief any time: reset `afDaily/{today-UTC}.count = 0`.
- **Search Console indexing — big win confirmed 2026-07-03: 1,260 indexed / 316 not** (was ~78 / 43 a few days earlier — the sitemap expansion + slug migration worked). The 316 not-indexed are expected to be mostly healthy categories now: "Page with redirect" (old bare-id URLs 308ing — will drain naturally), "Excluded by noindex" (thin off-season/date pages — intentional), plus some "Crawled – not indexed" authority-wait. Only investigate if a meaningful count sits in "Not found (404)" or "Server error (5xx)". Next signal to watch is the **Performance report**: impressions typically lag indexing by 1–3 weeks; clicks follow impressions.
- **Cost**: confirmed ~94% is the always-on warm Cloud Run min-instance (memory 66.7 Kč + CPU 21.7 Kč of ~94 Kč / 2wk). Firestore is free-tier (0 Kč) — the client-side live-clock optimization is **not needed for cost**. Decide `minInstances: 1` (keep warm for crawl) vs `0` (near-zero cost, cold starts) later, once indexed.
- **Optional cost hygiene** (console/gcloud, not code): Artifact Registry cleanup policy (keep last 3, delete untagged >7d) + GCS lifecycle rule on the Cloud Build bucket. ~1.3 Kč, low priority.
- **GA www-vs-apex** verification (from the original handoff) was never finished.
- Uptime check scheduled task exists (`fanaticscores-uptime-check`) — pings WC/today/CL/PL hourly, alerts on 500s.
