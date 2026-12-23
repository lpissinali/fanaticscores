/**
 * football-data.org: the site's main data source (since 2026-12-23).
 *
 * The scheduler copies everything into Firestore; no page or public endpoint
 * ever calls the API, so traffic and crawlers cannot affect API usage.
 *
 * Free plan: 10 calls/minute, no daily cap. Each scheduler run (1/min) makes at
 * most 1 matchday call + 4 sync calls = 5.
 *
 * Collections:
 *   fdComps/{code}    info, standings, scorers
 *   fdMatches/{code}  the whole season's matches (compact)
 *   fdTeams/{code}    teams and squads
 *   fdMeta/sync       sync timestamps
 *   matchdays/{date}  built from fdMatches (same doc shape as before)
 * Payloads are JSON strings: smaller, and Firestore rejects nested arrays.
 *
 * football-data.org ids are stored with an "fd" prefix so they can never be
 * confused with the api-football ids used by older pages.
 */

import { defineSecret } from 'firebase-functions/params';
import { getDb } from './adminInit';
import { LEAGUE_LIST, type CompetitionData, type MatchData, type MatchdayDoc, type TeamData } from './apiFootballFetch';

export const fdApiKey = defineSecret('FD_API_KEY');
const FD_BASE = 'https://api.football-data.org/v4';

/** Competitions served by football-data.org (codes match LEAGUE_LIST). */
export const FD_CODES = ['CL', 'PL', 'PD', 'SA', 'BL1', 'FL1', 'DED', 'PPL', 'ELC', 'BSA'];
const FD_SET = new Set(FD_CODES);
const TIER: Record<string, number> = { CL: 10, PL: 8, PD: 8, SA: 8, BL1: 7, FL1: 7, DED: 6, PPL: 6, BSA: 5, ELC: 4 };

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const COMP_SYNC_MS = HOUR;
const TEAMS_SYNC_MS = DAY;
const RETRY_MS = 10 * MIN;
/** api-football stopped delivering reliable results on this date. */
const BACKFILL_FROM = '2026-08-21';

// ── API types ────────────────────────────────────────────────────────────────

interface Pair { home: number | null; away: number | null }
interface FDTeam { id: number | null; name: string | null; shortName: string | null; tla: string | null; crest: string | null }
export interface FDMatch {
  id: number; utcDate: string; status: string; matchday: number | null; stage: string | null;
  minute?: number | null;
  competition?: { code: string };
  homeTeam: FDTeam; awayTeam: FDTeam;
  score: { winner: string | null; duration: string; fullTime: Pair; halfTime: Pair; penalties?: Pair };
}
interface FDTeamFull extends FDTeam {
  founded: number | null; venue: string | null; website: string | null;
  coach?: { name: string | null; nationality: string | null };
  squad?: { id: number; name: string; position: string | null; dateOfBirth: string | null }[];
}

// ── Stored match (mirrored in lib/serverApi/fdData.ts) ───────────────────────

export interface StoredTeamRef { id: string; name: string; short: string; tla: string; crest: string }
export interface StoredMatch {
  id: string; utc: string; status: string; minute: number | null; stage: string;
  home: string; away: string;               // team ids, see StoredSeason.teams
  score: [number | null, number | null];
  ht: [number | null, number | null];
  pen: [number | null, number | null] | null;
  winner: 'home' | 'away' | null;
}
export interface StoredSeason { teams: Record<string, StoredTeamRef>; matches: StoredMatch[] }

async function fdGet<T>(path: string, key: string): Promise<T | null> {
  try {
    const res = await fetch(FD_BASE + path, { headers: { 'X-Auth-Token': key } });
    if (!res.ok) {
      console.warn(`[fd] HTTP ${res.status} for ${path}`);
      return null;
    }
    return await res.json() as T;
  } catch (err) {
    console.warn(`[fd] fetch failed for ${path}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Mapping ──────────────────────────────────────────────────────────────────

/** "Arsenal FC" → "Arsenal", "Real Madrid CF" → "Real Madrid". */
export function cleanName(name: string): string {
  return name.replace(/\s+(FC|AFC|CF)$/, '').trim() || name;
}

export function mapStatus(status: string, duration: string): string {
  switch (status) {
    case 'IN_PLAY': return 'LIVE';
    case 'PAUSED':  return 'HT';
    case 'FINISHED': case 'AWARDED':
      return duration === 'PENALTY_SHOOTOUT' ? 'PEN' : duration === 'EXTRA_TIME' ? 'AET' : 'FT';
    case 'POSTPONED': return 'POSTPONED';
    case 'CANCELLED': case 'SUSPENDED': return 'CANCELLED';
    default: return 'SCHEDULED';
  }
}

export function stageLabel(stage: string | null, matchday: number | null): string {
  if (!stage || stage === 'REGULAR_SEASON') return matchday ? `Matchday ${matchday}` : '';
  const text = stage.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  return stage === 'LEAGUE_STAGE' && matchday ? `${text} · Matchday ${matchday}` : text;
}

function teamRef(t: FDTeam): StoredTeamRef {
  const name = cleanName(t.name ?? t.shortName ?? '');
  return { id: `fd${t.id}`, name, short: t.shortName ?? name, tla: t.tla ?? name.slice(0, 3).toUpperCase(), crest: t.crest ?? '' };
}

/** Undrawn knockout ties have no teams yet; those are skipped. */
const hasTeams = (m: FDMatch): boolean => Boolean(m.homeTeam?.id && m.awayTeam?.id);

export function toStoredMatch(m: FDMatch): StoredMatch {
  const status = mapStatus(m.status, m.score.duration);
  const pens = status === 'PEN' ? m.score.penalties ?? null : null;
  // football-data.org adds shootout goals to fullTime; take them out again.
  const minus = (full: number | null, pen: number | null | undefined) =>
    full === null ? null : full - (pens ? pen ?? 0 : 0);
  return {
    id: `fd${m.id}`, utc: m.utcDate, status, minute: m.minute ?? null,
    stage: stageLabel(m.stage, m.matchday),
    home: `fd${m.homeTeam.id}`, away: `fd${m.awayTeam.id}`,
    score: [minus(m.score.fullTime.home, pens?.home), minus(m.score.fullTime.away, pens?.away)],
    ht: [m.score.halfTime.home, m.score.halfTime.away],
    pen: pens ? [pens.home, pens.away] : null,
    winner: m.score.winner === 'HOME_TEAM' ? 'home' : m.score.winner === 'AWAY_TEAM' ? 'away' : null,
  };
}

export function toSeason(matches: FDMatch[]): StoredSeason {
  const teams: Record<string, StoredTeamRef> = {};
  const usable = matches.filter(hasTeams);
  for (const m of usable) for (const t of [m.homeTeam, m.awayTeam]) teams[`fd${t.id}`] ??= teamRef(t);
  return { teams, matches: usable.map(toStoredMatch) };
}

// ── Matchday docs ────────────────────────────────────────────────────────────

function docTeam(t: StoredTeamRef, score: number | null): TeamData {
  return { id: t.id, name: t.name, short: t.short, initial: t.tla, color: '#3a3a48', crest: t.crest || undefined, score };
}

export function buildCompetitions(date: string, seasons: Record<string, StoredSeason>): CompetitionData[] {
  const out: CompetitionData[] = [];
  for (const league of LEAGUE_LIST) {
    const season = seasons[league.code];
    const matches = season?.matches.filter(m => m.utc.startsWith(date)) ?? [];
    if (matches.length === 0) continue;
    matches.sort((a, b) => a.utc.localeCompare(b.utc));
    out.push({
      id: league.code, name: league.name, country: league.country, short: league.short, flag: league.flag,
      stage: matches[0].stage || undefined,
      matches: matches.map((m): MatchData => ({
        id: m.id, status: m.status, minute: m.minute, kickoffIso: m.utc,
        kickoff: m.status === 'SCHEDULED' ? m.utc.slice(11, 16) : undefined,
        home: docTeam(season.teams[m.home], m.score[0]),
        away: docTeam(season.teams[m.away], m.score[1]),
        winner: m.winner,
        penalty: m.pen ? { home: m.pen[0], away: m.pen[1] } : undefined,
      })),
    });
  }
  return out;
}

const LIVE = new Set(['LIVE', 'HT']);
const DONE = new Set(['FT', 'AET', 'PEN']);

function pickFeatured(comps: CompetitionData[]): MatchData | null {
  const all = comps.flatMap(c => c.matches.map(m => ({ c, m })));
  for (const test of [(s: string) => LIVE.has(s), (s: string) => s === 'SCHEDULED', (s: string) => DONE.has(s)]) {
    const group = all.filter(x => test(x.m.status)).sort((a, b) => (TIER[b.c.id] ?? 0) - (TIER[a.c.id] ?? 0));
    if (group.length > 0) return { ...group[0].m, competition: group[0].c.name };
  }
  return null;
}

/** 5 min around live matches, 30 min otherwise. */
export function nextFetch(comps: CompetitionData[], now: number): number {
  const busy = comps.filter(c => FD_SET.has(c.id)).flatMap(c => c.matches).some(m => {
    if (LIVE.has(m.status)) return true;
    const t = Date.parse(m.kickoffIso ?? '');
    return m.status === 'SCHEDULED' && t < now + 10 * MIN && t > now - 4 * HOUR;
  });
  return now + (busy ? 5 : 30) * MIN;
}

/**
 * Combine football-data.org competitions with whatever another source stored
 * for the remaining ones. Each competition has exactly one source.
 */
export function mergeDoc(date: string, fd: CompetitionData[], existing: Partial<MatchdayDoc> | null, now: number): MatchdayDoc {
  const others = (existing?.competitions ?? []).filter(c => !FD_SET.has(c.id));
  const order = new Map<string, number>(LEAGUE_LIST.map((l, i) => [l.code, i]));
  const competitions = [...fd, ...others].sort((a, b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  const today = new Date(now).toISOString().slice(0, 10);
  const staleBrief = !existing?.aiBrief || /^(No matches scheduled|Unable to generate)/.test(existing.aiBrief);
  return {
    ...existing,
    competitions,
    featured: pickFeatured(fd) ?? existing?.featured ?? null,
    hadErrors: false,
    hasLive: fd.some(c => c.matches.some(m => LIVE.has(m.status))),
    fetchedAt: now,
    nextFetchAfter: date === today ? nextFetch(fd, now) : now + (date < today ? DAY : 6 * HOUR),
    aiBrief: staleBrief ? null : existing?.aiBrief ?? null,
    aiBriefGeneratedAt: staleBrief ? 0 : existing?.aiBriefGeneratedAt ?? 0,
  };
}

async function loadSeasons(): Promise<Record<string, StoredSeason>> {
  const db = getDb();
  const snaps = await db.getAll(...FD_CODES.map(c => db.collection('fdMatches').doc(c)));
  const out: Record<string, StoredSeason> = {};
  for (const s of snaps) if (s.exists) out[s.id] = JSON.parse((s.data() as { json: string }).json) as StoredSeason;
  return out;
}

async function writeDays(dates: string[], seasons: Record<string, StoredSeason>): Promise<void> {
  const db = getDb();
  for (let i = 0; i < dates.length; i += 20) {
    const refs = dates.slice(i, i + 20).map(d => db.collection('matchdays').doc(d));
    const snaps = await db.getAll(...refs);
    const batch = db.batch();
    snaps.forEach(s => batch.set(s.ref, mergeDoc(
      s.id, buildCompetitions(s.id, seasons), s.exists ? s.data() as MatchdayDoc : null, Date.now(),
    )));
    await batch.commit();
  }
}

/** Build one date on request, from stored data only. False if out of range. */
export async function buildDay(date: string): Promise<boolean> {
  const offset = Date.parse(date) - Date.now();
  if (date < BACKFILL_FROM || offset > 200 * DAY) return false;
  const seasons = await loadSeasons();
  if (Object.keys(seasons).length === 0) return false;
  await writeDays([date], seasons);
  return true;
}

/** Fresh data for today (1 API call), or the stored day if the call fails. */
export async function fetchToday(date: string, key: string, existing: MatchdayDoc | null): Promise<MatchdayDoc> {
  const now = Date.now();
  // dateTo is exclusive.
  const next = new Date(Date.parse(date) + DAY).toISOString().slice(0, 10);
  const data = await fdGet<{ matches: FDMatch[] }>(`/matches?dateFrom=${date}&dateTo=${next}`, key);
  if (!data) {
    return {
      ...mergeDoc(date, existing?.competitions.filter(c => FD_SET.has(c.id)) ?? [], existing, now),
      hadErrors: true, nextFetchAfter: now + RETRY_MS,
    };
  }
  const byComp: Record<string, FDMatch[]> = {};
  for (const m of data.matches) {
    const code = m.competition?.code ?? '';
    if (FD_SET.has(code)) (byComp[code] ??= []).push(m);
  }
  const seasons = Object.fromEntries(Object.entries(byComp).map(([c, ms]) => [c, toSeason(ms)]));
  return mergeDoc(date, buildCompetitions(date, seasons), existing, now);
}

// ── Sync ─────────────────────────────────────────────────────────────────────

interface SyncState {
  next?: Record<string, number>;     // per competition: next sync time
  teamsAt?: Record<string, number>;
  synced?: Record<string, boolean>;  // season stored at least once
  nearAt?: number;                   // last rebuild of the surrounding days
  backfilled?: boolean;
}

function dateRange(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

async function syncCompetition(code: string, key: string, withTeams: boolean): Promise<{ ok: boolean; teams: boolean }> {
  const db = getDb();
  const season = await fdGet<{ matches: FDMatch[] }>(`/competitions/${code}/matches`, key);
  if (!season?.matches?.length) return { ok: false, teams: false };
  await db.collection('fdMatches').doc(code).set({ json: JSON.stringify(toSeason(season.matches)), at: Date.now() });

  type Standings = {
    area: { name: string; code: string; flag: string | null };
    competition: { id: number; name: string; type: string; emblem: string | null };
    season: { startDate: string; endDate: string; currentMatchday: number | null };
    standings: { type: string; group: string | null; table: {
      position: number; team: FDTeam; playedGames: number; form: string | null; won: number; draw: number; lost: number;
      points: number; goalsFor: number; goalsAgainst: number; goalDifference: number;
    }[] }[];
  };
  type Scorers = { scorers: { player: { name: string; nationality: string | null }; team: FDTeam; playedMatches: number | null; goals: number | null; assists: number | null; penalties: number | null }[] };
  const [table, scorers] = [
    await fdGet<Standings>(`/competitions/${code}/standings`, key),
    await fdGet<Scorers>(`/competitions/${code}/scorers?limit=20`, key),
  ];
  const update: Record<string, unknown> = { at: Date.now() };
  if (table?.standings) {
    update.info = JSON.stringify({ area: table.area, competition: table.competition, season: table.season });
    update.standings = JSON.stringify(table.standings.filter(s => s.type === 'TOTAL').map(s => ({
      group: s.group, rows: s.table.map(({ team, ...r }) => ({ ...r, team: teamRef(team) })),
    })));
  }
  if (scorers?.scorers) {
    update.scorers = JSON.stringify(scorers.scorers.map(s => ({ ...s, player: { name: s.player.name, nationality: s.player.nationality }, team: teamRef(s.team) })));
  }
  await db.collection('fdComps').doc(code).set(update, { merge: true });

  let teamsOk = false;
  if (withTeams) {
    const teams = await fdGet<{ teams: FDTeamFull[] }>(`/competitions/${code}/teams`, key);
    if (teams?.teams?.length) {
      await db.collection('fdTeams').doc(code).set({ at: Date.now(), json: JSON.stringify(teams.teams.map(t => ({
        ...teamRef(t), founded: t.founded, venue: t.venue, website: t.website,
        coach: t.coach?.name ? { name: t.coach.name, nationality: t.coach.nationality } : null,
        squad: (t.squad ?? []).map(p => ({ id: p.id, name: p.name, position: p.position, dob: p.dateOfBirth })),
      }))) });
      teamsOk = true;
    }
  }
  return { ok: Boolean(table && scorers), teams: teamsOk };
}

/** One step per scheduler run: sync the most overdue competition, then rebuild days when due. */
export async function syncStep(key: string): Promise<void> {
  const ref = getDb().collection('fdMeta').doc('sync');
  const state = ((await ref.get()).data() ?? {}) as SyncState;
  const now = Date.now();
  const next = state.next ?? {}, teamsAt = state.teamsAt ?? {}, synced = state.synced ?? {};

  const code = [...FD_CODES].sort((a, b) => (next[a] ?? 0) - (next[b] ?? 0))[0];
  if ((next[code] ?? 0) <= now) {
    const r = await syncCompetition(code, key, now - (teamsAt[code] ?? 0) > TEAMS_SYNC_MS);
    next[code] = now + (r.ok ? COMP_SYNC_MS : RETRY_MS);
    if (r.teams) teamsAt[code] = now;
    if (r.ok) synced[code] = true;
    await ref.set({ next, teamsAt, synced }, { merge: true });
    console.log(`[fd] synced ${code} ok=${r.ok} teams=${r.teams}`);
  }

  if (!FD_CODES.every(c => synced[c])) return;   // first load still running
  const today = new Date(now).toISOString().slice(0, 10);
  const plus = (days: number) => new Date(now + days * DAY).toISOString().slice(0, 10);
  if (!state.backfilled) {
    await writeDays(dateRange(BACKFILL_FROM, plus(14)).filter(d => d !== today), await loadSeasons());
    await ref.set({ backfilled: true, nearAt: now }, { merge: true });
    console.log('[fd] backfill done');
  } else if (now - (state.nearAt ?? 0) > HOUR) {
    // Finishes yesterday's late matches and keeps next week's schedule current.
    await writeDays(dateRange(plus(-2), plus(7)).filter(d => d !== today), await loadSeasons());
    await ref.set({ nearAt: now }, { merge: true });
  }
}
