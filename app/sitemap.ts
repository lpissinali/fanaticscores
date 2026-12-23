import type { MetadataRoute } from 'next';
import { matchPath, teamPath } from '@/lib/slugs';
import { currentTeamId } from '@/lib/teamIdMap';

const BASE = 'https://www.fanaticscores.com';

// ── Competition entries ───────────────────────────────────────────────────────

const COMPETITIONS: { code: string; priority: number }[] = [
  { code: 'CL',   priority: 0.9 },
  { code: 'PL',   priority: 0.9 },
  { code: 'PD',   priority: 0.9 },
  { code: 'SA',   priority: 0.8 },
  { code: 'BL1',  priority: 0.8 },
  { code: 'FL1',  priority: 0.8 },
  { code: 'WC',   priority: 0.9 },
  { code: 'EURO', priority: 0.9 },
  { code: 'CWC',  priority: 0.8 },
  { code: 'CA',   priority: 0.8 },
  { code: 'EL',   priority: 0.8 },
  { code: 'UECL', priority: 0.7 },
  { code: 'LIBT', priority: 0.8 },
  { code: 'AFCN', priority: 0.7 },
  { code: 'UNL',  priority: 0.7 },
  { code: 'CSUD', priority: 0.7 },
  { code: 'DED',  priority: 0.7 },
  { code: 'PPL',  priority: 0.7 },
  { code: 'SPL',  priority: 0.6 },
  { code: 'JPL',  priority: 0.6 },
  { code: 'TSL',  priority: 0.7 },
  { code: 'BSA',  priority: 0.7 },
  { code: 'ARG',  priority: 0.7 },
  { code: 'MX',   priority: 0.6 },
  { code: 'MLS',  priority: 0.6 },
  { code: 'ACL',   priority: 0.7 },
  { code: 'CAFCL', priority: 0.7 },
  { code: 'CCL',   priority: 0.7 },
  { code: 'GOLD',  priority: 0.7 },
  { code: 'ASIAN', priority: 0.7 },
  { code: 'CNL',   priority: 0.6 },
  { code: 'USC',   priority: 0.6 },
  { code: 'CDB',   priority: 0.7 },
];

// ── Team fetching ─────────────────────────────────────────────────────────────

// Fetch team IDs from standings for these leagues (sequential to avoid rate
// limits; each /standings call is cached for a week, so this is ~free after
// the first warm-up). Broadened from 8 to all domestic leagues + the main
// continental/national competitions so every club/nation gets a team page in
// the sitemap — the single biggest source of new indexable URLs.
const TEAM_LEAGUE_IDS = [
  // Top-5 European leagues
  39, 140, 135, 78, 61,
  // Other European leagues
  88, 94, 179, 144, 203, 307,
  // European 2nd divisions
  40, 141, 136, 79, 62,
  // Americas
  71, 128, 262, 253, 239, 265,
  // Asia
  98, 169,
  // Continental club + national-team tournaments (populate during their seasons)
  2, 3, 13, 1,
];

function currentSeason(): number {
  const now = new Date();
  return now.getMonth() < 6 ? now.getFullYear() - 1 : now.getFullYear();
}

async function fetchTeamIds(): Promise<{ id: string; name: string }[]> {
  // Skip at build time / without creds for two reasons (mirrors
  // fetchRecentWindow below): (a) fetchAF pulls in the Firestore Admin SDK,
  // which must stay out of the `next build` worker (native gRPC bindings crash
  // it on Windows); (b) the previous raw-fetch version burned 8 *uncached*
  // /standings calls per build AND per cold Cloud Run instance, since
  // `next: { revalidate }` is per-instance only. Entries appear on the first
  // production revalidation, where the fleet-wide Firestore cache (already
  // kept warm by the competition pages) makes this ~zero extra quota.
  if (process.env.NEXT_PHASE === 'phase-production-build') return [];
  const hasCreds =
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  if (!hasCreds) return [];

  const key = process.env.AF_API_KEY ?? '';
  if (!key) return [];

  const { fetchAF, hasBodyErrors } = await import('@/lib/serverApi/config');

  const season = currentSeason();
  const teams = new Map<string, string>(); // id → name (for the slugged URL)

  for (const leagueId of TEAM_LEAGUE_IDS) {
    try {
      // Read freshness of 1 week: standings entries are refreshed hourly by
      // competition-page traffic anyway; the sitemap only needs team IDs.
      // retries=0: with ~27 leagues, letting each cold/429 call back off for
      // up to 9s would blow the request timeout — skip a slow league instead.
      const res = await fetchAF(`/standings?league=${leagueId}&season=${season}`, 604800, 0);
      if (!res.ok) continue;

      const json = await res.json() as {
        errors?: unknown;
        response: Array<{
          league: { standings: Array<Array<{ team: { id: number; name?: string } }>> };
        }>;
      };
      if (hasBodyErrors(json.errors)) continue;

      const groups = json.response?.[0]?.league?.standings ?? [];
      for (const group of groups) {
        for (const row of group) {
          if (row.team?.id) teams.set(String(row.team.id), row.team.name ?? '');
        }
      }
    } catch {
      // Skip this league silently — sitemap still works without it
    }
  }

  // Teams with a current page are listed there; their old URL redirects.
  const { listFdTeams } = await import('@/lib/serverApi/fdData');
  const current = await listFdTeams();
  const archived = Array.from(teams, ([id, name]) => ({ id, name }))
    .filter(t => current.length === 0 || currentTeamId(t.id) === t.id);
  return [...current.map(t => ({ id: t.id, name: t.name })), ...archived];
}

// ── Sitemap ───────────────────────────────────────────────────────────────────

// ── Recent matches + populated dates ─────────────────────────────────────────

interface RecentMatchEntry { id: string; home: string; away: string; date: string }
interface RecentWindow { matches: RecentMatchEntry[]; datesWithMatches: string[] }

// Collect matches (id + team names + date, for slugged URLs) and the set of
// dates that actually had fixtures from the last `days` matchday docs — the
// same curated matches the site renders. Reads come from Firestore via the
// Admin SDK, so no extra api-football quota is used. Date pages with no doc /
// no matches are thin (empty) pages and are deliberately NOT sitemapped.
//
// IMPORTANT: firebase-admin is loaded with a *dynamic* import inside this
// function, never at module top-level. The sitemap route is executed during
// `next build`, and pulling the Admin SDK's native gRPC bindings into the build
// worker crashes it on Windows (exit 0xC0000409). Bailing out before the import
// at build time / when no credentials exist keeps the Admin SDK out of the
// build entirely. Returns empty then — populated on the daily production
// revalidation, where ADC is available.
async function fetchRecentWindow(now: Date, days = 30): Promise<RecentWindow> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return { matches: [], datesWithMatches: [] };
  const hasCreds =
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  if (!hasCreds) return { matches: [], datesWithMatches: [] };

  const { getMatchdayDoc } = await import('@/lib/serverApi/matchdayDoc');

  // Only the recent window: past-date matchday docs exist only for days that
  // were actually crawled (the scheduler writes today's doc; older ones are
  // created on-demand), so reading months back mostly returns nulls — expensive
  // and unproductive, and the big concurrent read OOM'd the instance at 512 MiB.
  // 30 days covers the days that reliably have docs; older match pages are found
  // by Google via links from the competition / date pages. Batched to cap memory.
  const ymds = Array.from({ length: days }, (_, i) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - (i + 1));
    return d.toISOString().slice(0, 10);
  });

  const BATCH = 15;
  const seen = new Set<string>();
  const matches: RecentMatchEntry[] = [];
  const datesWithMatches: string[] = [];
  for (let i = 0; i < ymds.length; i += BATCH) {
    const slice = ymds.slice(i, i + BATCH);
    const batch = await Promise.all(slice.map(ymd => getMatchdayDoc(ymd)));
    batch.forEach((doc, j) => {
      if (!doc) return;
      let dayHasMatches = false;
      for (const c of doc.competitions ?? []) {
        for (const m of c.matches ?? []) {
          if (!m?.id) continue;
          dayHasMatches = true;
          if (seen.has(String(m.id))) continue;
          seen.add(String(m.id));
          matches.push({
            id: String(m.id),
            home: m.home?.name ?? '',
            away: m.away?.name ?? '',
            date: slice[j],
          });
        }
      }
      if (dayHasMatches) datesWithMatches.push(slice[j]);
    });
  }
  return { matches, datesWithMatches };
}

export const revalidate = 86400; // regenerate daily

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const teams = await fetchTeamIds();
  const now = new Date();
  const { matches, datesWithMatches } = await fetchRecentWindow(now);

  const staticEntries: MetadataRoute.Sitemap = [
    { url: `${BASE}/en/today`,        lastModified: now, changeFrequency: 'daily',  priority: 1.0 },
    { url: `${BASE}/en/competitions`, lastModified: now, changeFrequency: 'weekly', priority: 0.8 },
    // NOTE: /en/studio is intentionally NOT listed — it is Disallowed in
    // robots.txt, and submitting a blocked URL triggers "Submitted URL blocked
    // by robots.txt" errors in Search Console.
    { url: `${BASE}/en/terms`,        lastModified: now, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${BASE}/en/privacy`,      lastModified: now, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${BASE}/en/cookies`,      lastModified: now, changeFrequency: 'yearly', priority: 0.3 },
  ];

  // Recent date pages (/en/YYYY-MM-DD), but ONLY dates whose matchday doc
  // actually has fixtures — an empty date page is thin content that drags the
  // index quality down ("Discovered/Crawled – not indexed"). Today is already
  // covered by /en/today (which carries its own canonical). Older date pages
  // remain reachable via internal links; they just aren't advertised.
  const recentDateEntries: MetadataRoute.Sitemap = datesWithMatches.map(ymd => ({
    url: `${BASE}/en/${ymd}`,
    lastModified: now,
    changeFrequency: 'weekly' as const,
    priority: 0.5,
  }));

  const competitionEntries: MetadataRoute.Sitemap = COMPETITIONS.map(({ code, priority }) => ({
    url: `${BASE}/en/competition/${code}`,
    lastModified: now,
    changeFrequency: 'daily',
    priority,
  }));

  // Slugged team URLs (/en/team/arsenal-42) — the bare-id form 308s here.
  const teamEntries: MetadataRoute.Sitemap = teams.map(({ id, name }) => ({
    url: `${BASE}${teamPath(id, name)}`,
    lastModified: now,
    changeFrequency: 'weekly',
    priority: 0.7,
  }));

  // Recent match pages — server-rendered result pages that make good
  // evergreen, long-tail content, now with descriptive slugged URLs
  // (/en/match/arsenal-vs-chelsea-2026-07-01-1435553).
  const matchEntries: MetadataRoute.Sitemap = matches.map(m => ({
    url: `${BASE}${matchPath(m.id, m.home, m.away, m.date)}`,
    lastModified: now,
    changeFrequency: 'weekly',
    priority: 0.5,
  }));

  return [...staticEntries, ...recentDateEntries, ...competitionEntries, ...teamEntries, ...matchEntries];
}
