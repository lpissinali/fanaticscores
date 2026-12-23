/**
 * api-football.com v3 fetching logic shared by scheduled + on-demand functions.
 * Replaces footballDataFetch.ts — single /fixtures?date=DATE call (all leagues at once).
 */

import { defineSecret } from 'firebase-functions/params';

export const afApiKey = defineSecret('AF_API_KEY');
const AF_BASE = 'https://v3.football.api-sports.io';

// League definitions ordered highest → lowest priority.
// id = api-football league ID, code = internal code kept for cache/UI consistency.
export const LEAGUE_LIST = [
  // ── International tournaments ────────────────────────────────────────────────
  { id: 1,   code: 'WC',   name: 'FIFA World Cup',          country: 'World',        short: 'WC',   flag: '#8b6914', type: 'CUP'    },
  { id: 15,  code: 'CWC',  name: 'Club World Cup',          country: 'World',        short: 'CWC',  flag: '#8b6914', type: 'CUP'    },
  { id: 4,   code: 'EURO', name: 'UEFA European Championship', country: 'Europe',    short: 'EURO', flag: '#1a3a6b', type: 'CUP'    },
  { id: 9,   code: 'CA',   name: 'Copa America',            country: 'S. America',   short: 'CA',   flag: '#006400', type: 'CUP'    },
  { id: 6,   code: 'AFCN', name: 'Africa Cup of Nations',   country: 'Africa',       short: 'AFCN', flag: '#8b4513', type: 'CUP'    },
  { id: 5,   code: 'UNL',  name: 'UEFA Nations League',     country: 'Europe',       short: 'UNL',  flag: '#1a3a6b', type: 'CUP'    },
  // ── UEFA club competitions ────────────────────────────────────────────────────
  { id: 2,   code: 'CL',   name: 'UEFA Champions League',   country: 'Europe',       short: 'UCL',  flag: '#1a3a6b', type: 'CUP'    },
  { id: 3,   code: 'EL',   name: 'UEFA Europa League',      country: 'Europe',       short: 'UEL',  flag: '#e87800', type: 'CUP'    },
  { id: 848, code: 'UECL', name: 'UEFA Conference League',  country: 'Europe',       short: 'UECL', flag: '#1a6b3a', type: 'CUP'    },
  // ── South American club competitions ─────────────────────────────────────────
  { id: 13,  code: 'LIBT', name: 'Copa Libertadores',       country: 'S. America',   short: 'LIBT', flag: '#006400', type: 'CUP'    },
  { id: 11,  code: 'CSUD', name: 'Copa Sudamericana',       country: 'S. America',   short: 'CSUD', flag: '#005500', type: 'CUP'    },
  // ── Other continental club competitions ──────────────────────────────────────
  { id: 17,  code: 'ACL',  name: 'AFC Champions League Elite', country: 'Asia',       short: 'ACL',  flag: '#c8102e', type: 'CUP'    },
  { id: 18,  code: 'ACL2', name: 'AFC Champions League Two',   country: 'Asia',       short: 'ACL2', flag: '#c8102e', type: 'CUP'    },
  { id: 12,  code: 'CAFCL',name: 'CAF Champions League',       country: 'Africa',     short: 'CAF',  flag: '#1a7a3a', type: 'CUP'    },
  { id: 16,  code: 'CCL',  name: 'CONCACAF Champions League',  country: 'N. America', short: 'CCL',  flag: '#0a4d8c', type: 'CUP'    },
  // ── International (national teams) ────────────────────────────────────────────
  { id: 22,  code: 'GOLD', name: 'CONCACAF Gold Cup',          country: 'N. America', short: 'GC',   flag: '#0a4d8c', type: 'CUP'    },
  { id: 7,   code: 'ASIAN',name: 'AFC Asian Cup',              country: 'Asia',       short: 'AC',   flag: '#c8102e', type: 'CUP'    },
  { id: 536, code: 'CNL',  name: 'CONCACAF Nations League',    country: 'N. America', short: 'CNL',  flag: '#0a4d8c', type: 'CUP'    },
  { id: 531, code: 'USC',  name: 'UEFA Super Cup',             country: 'Europe',     short: 'USC',  flag: '#1a3a6b', type: 'CUP'    },
  // ── Brazilian cup ─────────────────────────────────────────────────────────────
  { id: 73,  code: 'CDB',  name: 'Copa do Brasil',             country: 'Brazil',     short: 'CDB',  flag: '#006400', type: 'CUP'    },
  // ── Top 5 European leagues ────────────────────────────────────────────────────
  { id: 39,  code: 'PL',   name: 'Premier League',          country: 'England',      short: 'PL',   flag: '#3d0d6b', type: 'LEAGUE' },
  { id: 140, code: 'PD',   name: 'La Liga',                 country: 'Spain',        short: 'LL',   flag: '#8b0000', type: 'LEAGUE' },
  { id: 135, code: 'SA',   name: 'Serie A',                 country: 'Italy',        short: 'SA',   flag: '#003580', type: 'LEAGUE' },
  { id: 78,  code: 'BL1',  name: 'Bundesliga',              country: 'Germany',      short: 'BL',   flag: '#cc0000', type: 'LEAGUE' },
  { id: 61,  code: 'FL1',  name: 'Ligue 1',                 country: 'France',       short: 'L1',   flag: '#003189', type: 'LEAGUE' },
  // ── Other European leagues ────────────────────────────────────────────────────
  { id: 88,  code: 'DED',  name: 'Eredivisie',              country: 'Netherlands',  short: 'ERE',  flag: '#ff6600', type: 'LEAGUE' },
  { id: 94,  code: 'PPL',  name: 'Primeira Liga',           country: 'Portugal',     short: 'PPL',  flag: '#006600', type: 'LEAGUE' },
  { id: 179, code: 'SPL',  name: 'Scottish Premiership',    country: 'Scotland',     short: 'SPL',  flag: '#003399', type: 'LEAGUE' },
  { id: 144, code: 'JPL',  name: 'Jupiler Pro League',      country: 'Belgium',      short: 'JPL',  flag: '#fdda24', type: 'LEAGUE' },
  { id: 203, code: 'TSL',  name: 'Super Lig',               country: 'Turkey',       short: 'TSL',  flag: '#e30a17', type: 'LEAGUE' },
  { id: 307, code: 'SAPL', name: 'Saudi Pro League',        country: 'Saudi Arabia', short: 'SAPL', flag: '#006400', type: 'LEAGUE' },
  // ── Second divisions ─────────────────────────────────────────────────────────
  { id: 40,  code: 'ELC',  name: 'Championship',            country: 'England',      short: 'CH',   flag: '#2d0d5b', type: 'LEAGUE' },
  { id: 141, code: 'SD',   name: 'La Liga 2',               country: 'Spain',        short: 'LL2',  flag: '#8b0000', type: 'LEAGUE' },
  { id: 136, code: 'SB',   name: 'Serie B',                 country: 'Italy',        short: 'SB',   flag: '#003580', type: 'LEAGUE' },
  { id: 79,  code: 'BL2',  name: '2. Bundesliga',           country: 'Germany',      short: 'BL2',  flag: '#cc0000', type: 'LEAGUE' },
  { id: 62,  code: 'FL2',  name: 'Ligue 2',                 country: 'France',       short: 'L2',   flag: '#003189', type: 'LEAGUE' },
  // ── Americas ─────────────────────────────────────────────────────────────────
  { id: 71,  code: 'BSA',  name: 'Brasileirao',             country: 'Brazil',       short: 'BSA',  flag: '#006400', type: 'LEAGUE' },
  { id: 128, code: 'ARG',  name: 'Liga Profesional',        country: 'Argentina',    short: 'ARG',  flag: '#75aadb', type: 'LEAGUE' },
  { id: 262, code: 'MX',   name: 'Liga MX',                 country: 'Mexico',       short: 'MX',   flag: '#006847', type: 'LEAGUE' },
  { id: 253, code: 'MLS',  name: 'MLS',                     country: 'USA',          short: 'MLS',  flag: '#002a5c', type: 'LEAGUE' },
  { id: 239, code: 'COL',  name: 'Primera A',               country: 'Colombia',     short: 'COL',  flag: '#fcd116', type: 'LEAGUE' },
  { id: 265, code: 'CHI',  name: 'Primera Division',        country: 'Chile',        short: 'CHI',  flag: '#d52b1e', type: 'LEAGUE' },
  // ── Asia ─────────────────────────────────────────────────────────────────────
  { id: 98,  code: 'J1',   name: 'J1 League',               country: 'Japan',        short: 'J1',   flag: '#bc002d', type: 'LEAGUE' },
  { id: 169, code: 'CSL',  name: 'Chinese Super League',    country: 'China',        short: 'CSL',  flag: '#de2910', type: 'LEAGUE' },
  // ── Domestic cups ────────────────────────────────────────────────────────────
  { id: 45,  code: 'FAC',  name: 'FA Cup',                  country: 'England',      short: 'FAC',  flag: '#3d0d6b', type: 'CUP'    },
  { id: 48,  code: 'LCC',  name: 'Carabao Cup',             country: 'England',      short: 'EFL',  flag: '#3d0d6b', type: 'CUP'    },
  { id: 143, code: 'CDR',  name: 'Copa del Rey',            country: 'Spain',        short: 'CDR',  flag: '#8b0000', type: 'CUP'    },
  { id: 81,  code: 'DFB',  name: 'DFB-Pokal',               country: 'Germany',      short: 'DFB',  flag: '#cc0000', type: 'CUP'    },
  { id: 137, code: 'CI',   name: 'Coppa Italia',            country: 'Italy',        short: 'CI',   flag: '#003580', type: 'CUP'    },
  { id: 66,  code: 'CDF',  name: 'Coupe de France',         country: 'France',       short: 'CDF',  flag: '#003189', type: 'CUP'    },
] as const;

const ALLOWED_IDS:  Set<number>                              = new Set(LEAGUE_LIST.map(l => l.id as number));
const LEAGUE_BY_ID: Map<number, typeof LEAGUE_LIST[number]> = new Map(LEAGUE_LIST.map(l => [l.id as number, l]));

// Higher number = higher priority in featured-match selection.
const TIER: Record<number, number> = {
    // International
  1: 12, 4: 12, 9: 11, 6: 11, 15: 10,
  // UEFA club
  2: 10, 3: 9, 848: 7, 5: 7,
  // South American club
  13: 9, 11: 7,
  // Other continental club + international (national teams) + Brazilian cup
  17: 8, 18: 6, 12: 8, 16: 7, 22: 11, 7: 11, 536: 7, 531: 8, 73: 6,
  // Top 5 leagues
  39: 8, 140: 8, 135: 8, 78: 7, 61: 7,
  // Other European leagues
  88: 6, 94: 6, 179: 5, 144: 5, 203: 5, 307: 5,
  // 2nd divisions
  40: 4, 141: 4, 136: 4, 79: 4, 62: 4,
  // Americas
  71: 5, 128: 5, 262: 5, 253: 5, 239: 3, 265: 3,
  // Asia
  98: 4, 169: 3,
  // Domestic cups
  45: 6, 48: 4, 143: 6, 81: 6, 137: 6, 66: 6,
};

// ── Shared interfaces (mirrors football-data shape so Firestore + client stay unchanged) ──

export interface MatchdayDoc {
  competitions:       CompetitionData[];
  featured:           MatchData | null;
  hadErrors:          boolean;
  hasLive:            boolean;
  fetchedAt:          number;
  nextFetchAfter:     number;
  aiBrief:            string | null;
  aiBriefGeneratedAt: number;
  aiBriefStateHash?:  string;   // hash of live/FT state — skips API call when unchanged
  /** Match ids already submitted to IndexNow for this date (see indexNow.ts). */
  indexNowPinged?:    string[];
  /** Match ids whose AI recap was generated (see matchRecap.ts). */
  recapGenerated?:    string[];
  /** When the optional api-football extras were last fetched. */
  extrasAt?:          number;
}

export interface CompetitionData {
  id: string; name: string; country: string; short: string; flag: string;
  stage?: string;
  matches: MatchData[];
}

export interface MatchData {
  id: string; status: string; minute: string | number | null;
  /** Pre-formatted kickoff time — legacy: rendered in UTC because this code
   *  runs on Cloud Functions. Kept for backward compatibility with cached
   *  docs/clients; new clients should format kickoffIso locally instead. */
  kickoff?: string; competition?: string;
  /** Raw ISO kickoff datetime — clients format this in the viewer's timezone. */
  kickoffIso?: string;
  home: TeamData; away: TeamData;
  /** Winning side for a decided knockout tie (esp. when level after ET and
   *  settled on penalties). null when drawn / not applicable. */
  winner?: 'home' | 'away' | null;
  /** Penalty-shootout score — present only when status is 'PEN'. */
  penalty?: { home: number | null; away: number | null };
}

export interface TeamData {
  id: string; name: string; short: string; initial: string;
  color: string; crest?: string; score: number | null;
}

// ── api-football.com v3 raw types ───────────────────────────────────────────

interface AFFixtureStatus { short: string; elapsed: number | null; }
interface AFFixtureInfo   { id: number; date: string; status: AFFixtureStatus; }
interface AFLeague        { id: number; name: string; country: string; round: string; }
interface AFTeam          { id: number; name: string; logo: string; winner?: boolean | null; }
interface AFGoals         { home: number | null; away: number | null; }
interface AFFixture {
  fixture: AFFixtureInfo;
  league:  AFLeague;
  teams:   { home: AFTeam; away: AFTeam };
  goals:   AFGoals;
  score?:  { penalty?: { home: number | null; away: number | null } };
}

// ── Mapping helpers ──────────────────────────────────────────────────────────

function mapStatus(s: string): string {
  switch (s) {
    case '1H':
    case '2H':
    case 'ET':
    case 'BT':
    case 'P':   return 'LIVE';
    case 'HT':  return 'HT';
    case 'FT':  return 'FT';
    case 'AET': return 'AET';
    case 'PEN': return 'PEN';
    case 'PST': return 'POSTPONED';
    case 'CANC':
    case 'ABD':
    case 'SUSP':
    case 'INT': return 'CANCELLED';
    default:    return 'SCHEDULED';
  }
}

// Maximum realistic match duration: 90 min + 15 HT + 30 ET + 15 ET-HT + 20 penalties ≈ 170 min.
// We use 210 min (3.5 h) as a very conservative safety margin.
const STALE_LIVE_MS = 3.5 * 3_600_000;

/**
 * Map a raw api-football fixture to MatchData, applying a stale-LIVE guard.
 * If the fixture is still marked LIVE/HT but kickoff + STALE_LIVE_MS has passed,
 * we force the status to FT so stale data never gets written to Firestore.
 */
function mapFixtureToDoc(f: AFFixture, now: number): MatchData {
  let status = mapStatus(f.fixture.status.short);
  const kickoffMs = new Date(f.fixture.date).getTime();

  // Stale-LIVE guard: override to FT if the match should be long finished.
  if ((status === 'LIVE' || status === 'HT') && now - kickoffMs > STALE_LIVE_MS) {
    console.warn(`[apiFootballFetch] stale LIVE override for fixture ${f.fixture.id} (kickoff ${f.fixture.date})`);
    status = 'FT';
  }

  const elapsed = f.fixture.status.elapsed;
  const minute: string | number | null =
    (elapsed != null && (status === 'LIVE' || status === 'HT')) ? elapsed : null;

  // Winner side (api-football flags it on the team object for decided games).
  const winner: 'home' | 'away' | null =
    f.teams.home.winner === true ? 'home' :
    f.teams.away.winner === true ? 'away' : null;

  // Penalty-shootout score — only meaningful when the tie was settled on pens.
  const penalty = status === 'PEN' && f.score?.penalty
    ? { home: f.score.penalty.home ?? null, away: f.score.penalty.away ?? null }
    : undefined;

  return {
    id:      String(f.fixture.id),
    status,
    minute,
    kickoff: status === 'SCHEDULED' ? formatKickoff(f.fixture.date) : undefined,
    // Raw ISO so clients can show the kickoff in the *viewer's* timezone —
    // formatKickoff above runs in the Cloud Function (UTC), which showed
    // every visitor UTC times (2h off for CEST, 3h for Brasília, etc).
    kickoffIso: status === 'SCHEDULED' ? f.fixture.date : undefined,
    home:    mapTeam(f.teams.home, f.goals.home),
    away:    mapTeam(f.teams.away, f.goals.away),
    winner,
    penalty,
  };
}

function formatKickoff(isoDate: string): string {
  return new Date(isoDate).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function mapTeam(af: AFTeam, score: number | null): TeamData {
  const words = af.name.split(/\s+/);
  const initial = words.length >= 2
    ? words.map(w => w[0]).join('').slice(0, 3).toUpperCase()
    : af.name.slice(0, 3).toUpperCase();
  return {
    id:      String(af.id),
    name:    af.name,
    short:   words[0],
    initial,
    color:   '#3a3a48',
    crest:   af.logo || undefined,
    score,
  };
}

function parseRound(round: string): string | undefined {
  if (!round) return undefined;
  // "Regular Season - 20" → "Matchday 20", "Group Stage - A" → "Group Stage A"
  const m = round.match(/^(.+?)\s*-\s*(.+)$/);
  if (!m) return round;
  const [, prefix, suffix] = m;
  if (/regular\s+season/i.test(prefix)) return `Matchday ${suffix}`;
  return `${prefix} ${suffix}`;
}

// ── Next-fetch timing (unchanged from old implementation) ────────────────────

/**
 * SURVIVAL MODE (2026-10): cadence sized for the api-football **free tier
 * (100 requests/day, total)**. The scheduler is the only component that must
 * keep working — the date/today pages are built from the docs it writes, and
 * it does NOT pass through the web tier's daily budget — so it gets a fixed
 * ~20–25 calls/day and the web tier lives on the remainder (see
 * lib/serverApi/dailyBudget.ts).
 *
 * Budget arithmetic for a typical day: ~8 h with live matches at 30 min = 16
 * calls, plus ~16 quiet hours at 3 h = 5 calls → ~21/day.
 *
 * The trade is explicit and accepted: scores now lag by up to 30 minutes, so
 * this is a results/archive site rather than a live-scores site. Restore the
 * old 5-min cadence (and the TTLs in config.ts) if a paid plan comes back.
 */
export function calcNextFetch(date: string, hasLive: boolean, hadErrors: boolean, now: number, nearKickoff = false): number {
  const today = new Date().toISOString().slice(0, 10);
  if (date < today) return hadErrors ? now + 3 * 3_600_000 : now + 24 * 3_600_000;
  if (date > today) return now + (hadErrors ? 3 * 3_600_000 : 12 * 3_600_000);
  // nearKickoff: a fixture kicks off within ~30 min, or kicked off recently
  // but api-football hasn't flipped its status to live yet.
  if (hasLive || nearKickoff) return now + 30 * 60_000;   // was 5 min
  if (hadErrors) return now + 60 * 60_000;
  return now + 3 * 3_600_000;                             // no live: every 3 h (was 30 min)
}

// ── Main fetch ───────────────────────────────────────────────────────────────

export async function fetchMatchday(date: string, apiKey: string): Promise<MatchdayDoc> {
  const now = Date.now();
  let hadErrors = false;
  let fixtures: AFFixture[] = [];

  try {
    const res = await fetch(`${AF_BASE}/fixtures?date=${date}&timezone=UTC`, {
      headers: { 'x-apisports-key': apiKey },
    });
    if (res.status === 429 || !res.ok) {
      console.warn(`[apiFootballFetch] HTTP ${res.status} for date=${date}`);
      hadErrors = true;
    } else {
      const json = await res.json() as { response: AFFixture[]; errors: unknown };
      // api-football returns errors as an object (non-empty = problem)
      const errors = json.errors;
      if (errors && typeof errors === 'object' && Object.keys(errors as object).length > 0) {
        console.warn('[apiFootballFetch] API errors:', errors);
        hadErrors = true;
      }
      fixtures = json.response ?? [];
    }
  } catch (err) {
    console.error('[apiFootballFetch] fetch threw:', err);
    hadErrors = true;
  }

  // Group by league ID (whitelisted only)
  const byLeague = new Map<number, AFFixture[]>();
  for (const f of fixtures) {
    if (!ALLOWED_IDS.has(f.league.id)) continue;
    const arr = byLeague.get(f.league.id) ?? [];
    arr.push(f);
    byLeague.set(f.league.id, arr);
  }

  // Build competitions in priority order
  const competitions: CompetitionData[] = [];
  for (const leagueDef of LEAGUE_LIST) {
    const group = byLeague.get(leagueDef.id);
    if (!group || group.length === 0) continue;

    competitions.push({
      id:      leagueDef.code,
      name:    leagueDef.name,
      country: leagueDef.country,
      short:   leagueDef.short,
      flag:    leagueDef.flag,
      stage:   parseRound(group[0].league.round),
      matches: group.map(f => mapFixtureToDoc(f, now)),
    });
  }

  const whitelisted = fixtures.filter(f => ALLOWED_IDS.has(f.league.id));

  // A fixture is truly live only if it hasn't exceeded the stale threshold.
  const LIVE_SHORT = ['1H', '2H', 'ET', 'BT', 'P', 'HT'];
  const liveFx  = whitelisted.filter(f => LIVE_SHORT.includes(f.fixture.status.short) && now - new Date(f.fixture.date).getTime() <= STALE_LIVE_MS);
  const schedFx = whitelisted.filter(f => f.fixture.status.short === 'NS' || f.fixture.status.short === 'TBD');
  const finFx   = whitelisted.filter(f => {
    if (['FT', 'AET', 'PEN'].includes(f.fixture.status.short)) return true;
    // Stale LIVE/HT counts as finished
    if (!LIVE_SHORT.includes(f.fixture.status.short)) return false;
    return now - new Date(f.fixture.date).getTime() > STALE_LIVE_MS;
  });

  const hasLive = liveFx.length > 0;

  // A fixture about to kick off (≤30 min) or recently kicked off but still
  // marked NS/TBD (api-football flips the status a few minutes late) means
  // we must poll at the live cadence — see calcNextFetch.
  const nearKickoff = fixtures.some(f => {
    const s = f.fixture.status.short;
    if (s !== 'NS' && s !== 'TBD') return false;
    const t = new Date(f.fixture.date).getTime();
    return Number.isFinite(t) && t < now + 30 * 60_000 && t > now - 4 * 3_600_000;
  });

  // Pick the highest-priority featured match.
  let featured: MatchData | null = null;
  const tryGroups = [liveFx, schedFx, finFx];

  for (const group of tryGroups) {
    if (group.length === 0) continue;
    const best = group.reduce((b, m) =>
      (TIER[m.league.id] ?? 0) >= (TIER[b.league.id] ?? 0) ? m : b
    );
    featured = {
      ...mapFixtureToDoc(best, now),
      competition: LEAGUE_BY_ID.get(best.league.id)?.name ?? best.league.name,
    };
    break;
  }

  return {
    competitions,
    featured,
    hadErrors,
    hasLive,
    fetchedAt:          now,
    nextFetchAfter:     calcNextFetch(date, hasLive, hadErrors, now, nearKickoff),
    aiBrief:            null,
    aiBriefGeneratedAt: 0,
  };
}