# Handover / live state — FanaticScores

> **Living doc — agent-maintained.** Per the convention in [`CLAUDE.md`](CLAUDE.md)
> ("Keep HANDOVER.md current — on EVERY change"), the agent updates this file in the
> same turn as any code change: what changed, under which deploy target, plus new
> gotchas/follow-ups. Items under "Done — pending deploy" move out once the user
> confirms a deploy. It captures session/deploy state only; durable architecture
> (quota model, cache layers, file map, conventions) lives in `CLAUDE.md` and
> [`lib/serverApi/README.md`](lib/serverApi/README.md).

## ⚠️ Deploy state

- **FUNCTIONS — ✅ deployed 2026-07-01** via `firebase deploy --only functions` (predeploy build hook active).
- **WEB — ⏳ PENDING (git push) — URGENT.** The live site is OOMing at 512 MiB ("connection termination"); the pending deploy includes **`memoryMiB` reverted to 1024** (site-down fix — deploy this ASAP). Full list of changes on disk since the last deploy:
  - **Stale-fixture guard** — a not-finished fixture whose kickoff is >3.5h past renders as finished (no more "finished game shows LIVE/upcoming"). Added to the competition page `FixtureSection` and the match page (`effectiveStatus`). Root cause: the stale-cache-on-budget-lockout serving frozen fixture data.
  - **`[af-upstream]` diagnostic log** in `config.ts` `fetchUpstream` — logs a categorized line on every upstream call so Cloud Logging can show what's spending the daily budget.
  - **Cheaper crawled match pages + new Match Stats section.** The budget culprit was Googlebot walking the now-larger match graph (~4 api calls/page). Bots (`lite`, detected via `isCrawler()` user-agent) now get only fixture + standings (~4 → **2** calls). Real visitors get stats + h2h — and the previously-wasted `/statistics` call now powers a new **Match Stats** section on the match page (possession / shots / on-target / xG / corners / fouls comparison bars in `StatsSection`, self-hiding when the comp doesn't provide the data). `lite` opt added to `fetchMatchDetail`.
  - **AdSense meta** — `<meta name="google-adsense-account" content="ca-pub-4831931651277615">` added via root `app/layout.tsx` metadata `other`.
- **FUNCTIONS — ✅ deployed 2026-07-01** (unchanged since).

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

- **Resubmit the sitemap** in Search Console (both deploys are live). Then watch **Pages** (Indexed vs "Crawled/Discovered – not indexed") and **Crawl stats** (404/5xx should flatten now that quota-trips serve stale cache instead of 404).
- **Short-term watch:** Cloud Run logs for 503 / "connection termination" (running at 512 MiB again). If any recur, bump `apphosting.yaml` `memoryMiB` back to 1024.
- **Budget root cause FOUND (2026-07-01):** Googlebot crawling the match-page graph — each match page cost fixture + statistics + h2h + standings (~4 calls), and the expanded sitemap gave it far more pages to first-crawl. Burn is concentrated in the overnight/live UTC window per the api-football graph. **Fix applied (pending web deploy):** match pages now cost ~2 calls for crawlers (see above). After deploy, re-check the `[af-upstream]` categories + the daily % — if still tripping, next levers: same `lite` treatment for team/competition pages (skip scorers/h2h for bots), or raise `DAILY_LIMIT` toward 7,200 (needs PitaCopa headroom). Immediate relief any time: reset `afDaily/{today-UTC}.count = 0`.
- **Search Console indexing** (~78 indexed / 43 not): needs the user to share the top "not indexed" reasons to know if there's a real fix vs. the new-domain authority wait. `site:` count (~310) is inflated — trust GSC. Give changes days–weeks; don't spam "Validate fix".
- **Cost**: confirmed ~94% is the always-on warm Cloud Run min-instance (memory 66.7 Kč + CPU 21.7 Kč of ~94 Kč / 2wk). Firestore is free-tier (0 Kč) — the client-side live-clock optimization is **not needed for cost**. Decide `minInstances: 1` (keep warm for crawl) vs `0` (near-zero cost, cold starts) later, once indexed.
- **Optional cost hygiene** (console/gcloud, not code): Artifact Registry cleanup policy (keep last 3, delete untagged >7d) + GCS lifecycle rule on the Cloud Build bucket. ~1.3 Kč, low priority.
- **GA www-vs-apex** verification (from the original handoff) was never finished.
- Uptime check scheduled task exists (`fanaticscores-uptime-check`) — pings WC/today/CL/PL hourly, alerts on 500s.
