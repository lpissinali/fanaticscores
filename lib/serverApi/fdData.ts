/**
 * Reads football-data.org data that the scheduler stored in Firestore
 * (functions/src/fd.ts). Never calls the API: a page view costs at most a few
 * Firestore reads, and usually none thanks to the per-instance cache below.
 *
 * Every function returns null when the data isn't there, and callers fall back
 * to the archived api-football data.
 */

import 'server-only';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import type { CompetitionDetailData, CompFixture } from './competitionDetails';
import type { MatchDetailData, RelatedFixture, StandingRow, MatchStatus } from './matchDetails';
import type { TeamDetailData, TeamMatch, TeamPlayer } from './teamDetails';
import { getMatchdayDoc } from './matchdayDoc';
import { isOutdatedFixture } from '../freshness';

export const FD_CODES = ['CL', 'PL', 'PD', 'SA', 'BL1', 'FL1', 'DED', 'PPL', 'ELC', 'BSA'];

export const isFdId = (id: string): boolean => /^fd\d+$/.test(id);

// ── Stored shapes (written by functions/src/fd.ts, keep in sync) ─────────────

interface TeamRef { id: string; name: string; short: string; tla: string; crest: string }
interface Match {
  id: string; utc: string; status: string; minute: number | null; stage: string;
  home: string; away: string;
  score: [number | null, number | null];
  ht: [number | null, number | null];
  pen: [number | null, number | null] | null;
  winner: 'home' | 'away' | null;
}
interface Season { teams: Record<string, TeamRef>; matches: Match[] }
interface Team extends TeamRef {
  founded: number | null; venue: string | null; website: string | null;
  coach: { name: string; nationality: string | null } | null;
  squad: { id: number; name: string; position: string | null; dob: string | null }[];
}
interface TableRow {
  position: number; team: TeamRef; playedGames: number; form: string | null; won: number; draw: number; lost: number;
  points: number; goalsFor: number; goalsAgainst: number; goalDifference: number;
}
interface Info {
  area: { name: string; code: string; flag: string | null };
  competition: { id: number; name: string; type: string; emblem: string | null };
  season: { startDate: string; endDate: string; currentMatchday: number | null };
}
interface Scorer {
  player: { name: string; nationality: string | null }; team: TeamRef;
  playedMatches: number | null; goals: number | null; assists: number | null; penalties: number | null;
}

// ── Cached Firestore reads ───────────────────────────────────────────────────

const CACHE_MS = 5 * 60_000;
const cache = new Map<string, { at: number; value: Promise<Record<string, unknown> | null> }>();

function hasCreds(): boolean {
  if (process.env.NEXT_PHASE === 'phase-production-build') return false;
  return process.env.NODE_ENV === 'production' || Boolean(process.env.GOOGLE_APPLICATION_CREDENTIALS);
}

/** Reads a doc and parses its JSON string fields once per cache window. */
async function read(collection: string, code: string): Promise<Record<string, unknown> | null> {
  if (!hasCreds()) return null;
  const key = `${collection}/${code}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = (async () => {
    try {
      const app = getApps()[0] ?? initializeApp();
      const snap = await getFirestore(app).collection(collection).doc(code).get();
      if (!snap.exists) return null;
      return Object.fromEntries(Object.entries(snap.data() ?? {})
        .map(([k, v]) => [k, typeof v === 'string' ? JSON.parse(v) as unknown : v]));
    } catch (err) {
      console.warn(`[fdData] read failed for ${key}:`, err instanceof Error ? err.message : err);
      cache.delete(key);
      return null;
    }
  })();
  cache.set(key, { at: Date.now(), value });
  return value;
}

const season = async (code: string) => (await read('fdMatches', code))?.json as Season | undefined;
const teamsOf = async (code: string) => (await read('fdTeams', code))?.json as Team[] | undefined;

// ── Helpers ──────────────────────────────────────────────────────────────────

const CUPS = new Set(['CL']);
const DONE = new Set(['FT', 'AET', 'PEN']);
/** Status codes the competition page expects. */
const RAW: Record<string, string> = { SCHEDULED: 'NS', LIVE: '2H', POSTPONED: 'PST', CANCELLED: 'CANC' };
const upcoming = (m: Match) => !DONE.has(m.status) && m.status !== 'CANCELLED' && m.status !== 'POSTPONED' && !isOutdatedFixture(m.status, m.utc);
const byDate = (a: Match, b: Match) => a.utc.localeCompare(b.utc);

function toCompFixture(m: Match, s: Season): CompFixture {
  const side = (id: string, score: number | null) => ({ id, name: s.teams[id].name, crest: s.teams[id].crest, score });
  return {
    id: m.id, utcDate: m.utc, status: RAW[m.status] ?? m.status, round: m.stage || null, winner: m.winner,
    penalty: m.pen ? { home: m.pen[0], away: m.pen[1] } : undefined,
    homeTeam: side(m.home, m.score[0]), awayTeam: side(m.away, m.score[1]),
  };
}

// ── Competition ──────────────────────────────────────────────────────────────

export async function getFdCompetition(code: string): Promise<CompetitionDetailData | null> {
  if (!FD_CODES.includes(code)) return null;
  const [s, doc] = await Promise.all([season(code), read('fdComps', code)]);
  const info = doc?.info as Info | undefined;
  if (!s || !info) return null;
  const tables = (doc?.standings ?? []) as { group: string | null; rows: TableRow[] }[];
  const scorers = (doc?.scorers ?? []) as Scorer[];
  const ended = Date.now() > Date.parse(info.season.endDate) + 86_400_000;
  const top = tables[0]?.rows[0];
  const sorted = [...s.matches].sort(byDate);
  return {
    info: {
      id: info.competition.id, code, name: info.competition.name, type: CUPS.has(code) ? 'CUP' : 'LEAGUE',
      emblem: info.competition.emblem, area: info.area,
      season: {
        startDate: info.season.startDate, endDate: info.season.endDate, currentMatchday: info.season.currentMatchday,
        winner: ended && !CUPS.has(code) && top ? { name: top.team.name, crest: top.team.crest } : null,
      },
    },
    standingGroups: tables.filter(t => t.rows.some(r => r.playedGames > 0)).map(t => ({
      name: tables.length > 1 ? t.group ?? '' : '',
      rows: t.rows.map(r => ({
        position: r.position, teamId: r.team.id, teamName: r.team.name, teamShort: r.team.tla, teamCrest: r.team.crest,
        played: r.playedGames, won: r.won, draw: r.draw, lost: r.lost, goalsFor: r.goalsFor, goalsAgainst: r.goalsAgainst,
        goalDifference: r.goalDifference, points: r.points, form: r.form,
      })),
    })),
    scorers: scorers.map(x => ({
      playerName: x.player.name, nationality: x.player.nationality ?? '', teamName: x.team.name, teamShort: x.team.tla,
      teamCrest: x.team.crest, goals: x.goals ?? 0, assists: x.assists, penalties: x.penalties, playedMatches: x.playedMatches ?? 0,
    })),
    upcomingFixtures: sorted.filter(upcoming).slice(0, 5).map(m => toCompFixture(m, s)),
    recentResults: sorted.filter(m => DONE.has(m.status)).slice(-5).reverse().map(m => toCompFixture(m, s)),
  };
}

// ── Teams ────────────────────────────────────────────────────────────────────

function position(p: string | null): TeamPlayer['position'] {
  if (!p) return 'Unknown';
  if (/keeper/i.test(p)) return 'Goalkeeper';
  if (/back|defen/i.test(p)) return 'Defender';
  if (/midfield/i.test(p)) return 'Midfielder';
  if (/forward|wing|offen|attack|striker/i.test(p)) return 'Forward';
  return 'Unknown';
}

function age(dob: string | null): number | null {
  const t = Date.parse(dob ?? '');
  return Number.isFinite(t) ? Math.floor((Date.now() - t) / (365.25 * 86_400_000)) : null;
}

function toTeamMatch(m: Match, s: Season, code: string, competition: string): TeamMatch {
  const status = DONE.has(m.status) ? 'FINISHED' : m.status === 'LIVE' || m.status === 'HT' ? 'IN_PLAY' : m.status;
  const side = (id: string, score: number | null) => ({ id, name: s.teams[id].name, crest: s.teams[id].crest, score });
  return {
    id: m.id, utcDate: m.utc, status, competition, compCode: code,
    homeTeam: side(m.home, m.score[0]), awayTeam: side(m.away, m.score[1]),
  };
}

export async function getFdTeam(id: string): Promise<TeamDetailData | null> {
  if (!isFdId(id)) return null;
  let ref: TeamRef | undefined;
  let full: Team | undefined;
  const comps: { code: string; name: string }[] = [];
  const all: TeamMatch[] = [];
  await Promise.all(FD_CODES.map(async code => {
    const [s, doc, teams] = await Promise.all([season(code), read('fdComps', code), teamsOf(code)]);
    if (!s?.teams[id]) return;
    ref = s.teams[id];
    const t = teams?.find(x => x.id === id);
    if (t && (!full || t.squad.length > full.squad.length)) full = t;
    const name = (doc?.info as Info | undefined)?.competition.name ?? code;
    comps.push({ code, name });
    for (const m of s.matches) if (m.home === id || m.away === id) all.push(toTeamMatch(m, s, code, name));
  }));
  if (!ref) return null;
  const { name, short, tla, crest } = ref;
  all.sort((a, b) => a.utcDate.localeCompare(b.utcDate));
  const open = (m: TeamMatch) => (m.status === 'SCHEDULED' || m.status === 'IN_PLAY') && !isOutdatedFixture(m.status, m.utcDate);
  return {
    info: {
      id, name, shortName: short, tla, crest, address: null,
      website: full?.website ?? null, founded: full?.founded ?? null, clubColors: null, venue: full?.venue ?? null,
      coach: full?.coach ? { ...full.coach, contractUntil: null } : null,
      squad: (full?.squad ?? []).map(p => ({ id: String(p.id), name: p.name, position: position(p.position), age: age(p.dob) })),
      runningCompetitions: comps.map(c => ({ id: c.code, name: c.name, code: c.code, type: CUPS.has(c.code) ? 'CUP' : 'LEAGUE', emblem: null })),
    },
    recentMatches: all.filter(m => m.status === 'FINISHED').slice(-6).reverse(),
    upcomingMatches: all.filter(open).slice(0, 5),
  };
}

export async function listFdTeams(): Promise<TeamRef[]> {
  const seasons = await Promise.all(FD_CODES.map(season));
  return Object.values(Object.assign({}, ...seasons.map(s => s?.teams ?? {})) as Record<string, TeamRef>);
}

// ── Matches ──────────────────────────────────────────────────────────────────

async function findMatch(id: string): Promise<{ m: Match; s: Season; code: string } | null> {
  for (const code of FD_CODES) {
    const s = await season(code);
    const m = s?.matches.find(x => x.id === id);
    if (s && m) return { m, s, code };
  }
  return null;
}

export async function getFdMatch(id: string): Promise<MatchDetailData | null> {
  if (!isFdId(id)) return null;
  const found = await findMatch(id);
  if (!found) return null;
  const { s, code } = found;
  let m = found.m;
  const date = m.utc.slice(0, 10);

  // The season copy is refreshed hourly; today's doc every few minutes.
  if (!DONE.has(m.status) && date <= new Date().toISOString().slice(0, 10)) {
    const day = await getMatchdayDoc(date);
    const live = day?.competitions.flatMap(c => c.matches).find(x => x.id === id);
    if (live && live.status !== 'SCHEDULED') {
      m = {
        ...m, status: live.status, minute: typeof live.minute === 'number' ? live.minute : null,
        score: [live.home.score, live.away.score], winner: live.winner ?? null,
        pen: live.penalty ? [live.penalty.home, live.penalty.away] : null,
      };
    }
  }

  const comp = await getFdCompetition(code);
  const teams = await teamsOf(code);
  const missing = isOutdatedFixture(m.status, m.utc) && m.status !== 'POSTPONED' && m.status !== 'CANCELLED';
  const side = (teamId: string, score: number | null) => {
    const t = s.teams[teamId];
    return { id: teamId, name: t.name, short: t.short, initial: t.tla, color: '#3a3a48', crest: t.crest, score: missing ? null : score };
  };
  const matchday = m.stage.match(/Matchday (\d+)/)?.[1];
  const stage = m.stage.replace(/( · )?Matchday \d+/, '');
  return {
    id, status: m.status as MatchStatus, minute: m.minute, kickoff: m.utc,
    competition: comp?.info.name ?? code, compCountry: comp?.info.area.name ?? '',
    compCode: code, compType: CUPS.has(code) ? 'CUP' : 'LEAGUE',
    matchday: matchday ? Number(matchday) : null, stage: stage || null,
    venue: teams?.find(t => t.id === m.home)?.venue ?? null, referee: null,
    halfTime: { home: missing ? null : m.ht[0], away: missing ? null : m.ht[1] },
    penalty: m.pen ? { home: m.pen[0], away: m.pen[1] } : null, winner: m.winner,
    home: side(m.home, m.score[0]), away: side(m.away, m.score[1]),
    events: [], shootout: [], stats: null, h2h: null,
    standings: CUPS.has(code) ? [] : (comp?.standingGroups[0]?.rows ?? []) as StandingRow[],
    resultUnavailable: missing,
  };
}

export async function getFdRelated(code: string, excludeId: string, limit: number): Promise<RelatedFixture[] | null> {
  if (!FD_CODES.includes(code)) return null;
  const s = await season(code);
  if (!s) return null;
  const sorted = s.matches.filter(m => m.id !== excludeId).sort(byDate);
  const next = sorted.filter(upcoming).slice(0, limit);
  const list = next.length > 0 ? next : sorted.filter(m => DONE.has(m.status)).slice(-limit).reverse();
  const side = (id: string, score: number | null) => ({ ...s.teams[id], score });
  return list.map(m => ({
    id: m.id, utcDate: m.utc, status: m.status,
    homeTeam: side(m.home, m.score[0]), awayTeam: side(m.away, m.score[1]),
  }));
}
