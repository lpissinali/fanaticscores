"use strict";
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
var __rest = (this && this.__rest) || function (s, e) {
    var t = {};
    for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
        t[p] = s[p];
    if (s != null && typeof Object.getOwnPropertySymbols === "function")
        for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
            if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
                t[p[i]] = s[p[i]];
        }
    return t;
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.FD_CODES = exports.fdApiKey = void 0;
exports.cleanName = cleanName;
exports.mapStatus = mapStatus;
exports.stageLabel = stageLabel;
exports.toStoredMatch = toStoredMatch;
exports.toSeason = toSeason;
exports.buildCompetitions = buildCompetitions;
exports.nextFetch = nextFetch;
exports.mergeDoc = mergeDoc;
exports.buildDay = buildDay;
exports.fetchToday = fetchToday;
exports.syncStep = syncStep;
const params_1 = require("firebase-functions/params");
const adminInit_1 = require("./adminInit");
const apiFootballFetch_1 = require("./apiFootballFetch");
exports.fdApiKey = (0, params_1.defineSecret)('FD_API_KEY');
const FD_BASE = 'https://api.football-data.org/v4';
/** Competitions served by football-data.org (codes match LEAGUE_LIST). */
exports.FD_CODES = ['CL', 'PL', 'PD', 'SA', 'BL1', 'FL1', 'DED', 'PPL', 'ELC', 'BSA'];
const FD_SET = new Set(exports.FD_CODES);
const TIER = { CL: 10, PL: 8, PD: 8, SA: 8, BL1: 7, FL1: 7, DED: 6, PPL: 6, BSA: 5, ELC: 4 };
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const COMP_SYNC_MS = HOUR;
const TEAMS_SYNC_MS = DAY;
const RETRY_MS = 10 * MIN;
/** api-football stopped delivering reliable results on this date. */
const BACKFILL_FROM = '2026-08-21';
async function fdGet(path, key) {
    try {
        const res = await fetch(FD_BASE + path, { headers: { 'X-Auth-Token': key } });
        if (!res.ok) {
            console.warn(`[fd] HTTP ${res.status} for ${path}`);
            return null;
        }
        return await res.json();
    }
    catch (err) {
        console.warn(`[fd] fetch failed for ${path}:`, err instanceof Error ? err.message : err);
        return null;
    }
}
// ── Mapping ──────────────────────────────────────────────────────────────────
/** "Arsenal FC" → "Arsenal", "Real Madrid CF" → "Real Madrid". */
function cleanName(name) {
    return name.replace(/\s+(FC|AFC|CF)$/, '').trim() || name;
}
function mapStatus(status, duration) {
    switch (status) {
        case 'IN_PLAY': return 'LIVE';
        case 'PAUSED': return 'HT';
        case 'FINISHED':
        case 'AWARDED':
            return duration === 'PENALTY_SHOOTOUT' ? 'PEN' : duration === 'EXTRA_TIME' ? 'AET' : 'FT';
        case 'POSTPONED': return 'POSTPONED';
        case 'CANCELLED':
        case 'SUSPENDED': return 'CANCELLED';
        default: return 'SCHEDULED';
    }
}
function stageLabel(stage, matchday) {
    if (!stage || stage === 'REGULAR_SEASON')
        return matchday ? `Matchday ${matchday}` : '';
    const text = stage.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    return stage === 'LEAGUE_STAGE' && matchday ? `${text} · Matchday ${matchday}` : text;
}
function teamRef(t) {
    var _a, _b, _c, _d, _e;
    const name = cleanName((_b = (_a = t.name) !== null && _a !== void 0 ? _a : t.shortName) !== null && _b !== void 0 ? _b : '');
    return { id: `fd${t.id}`, name, short: (_c = t.shortName) !== null && _c !== void 0 ? _c : name, tla: (_d = t.tla) !== null && _d !== void 0 ? _d : name.slice(0, 3).toUpperCase(), crest: (_e = t.crest) !== null && _e !== void 0 ? _e : '' };
}
/** Undrawn knockout ties have no teams yet; those are skipped. */
const hasTeams = (m) => { var _a, _b; return Boolean(((_a = m.homeTeam) === null || _a === void 0 ? void 0 : _a.id) && ((_b = m.awayTeam) === null || _b === void 0 ? void 0 : _b.id)); };
function toStoredMatch(m) {
    var _a, _b;
    const status = mapStatus(m.status, m.score.duration);
    const pens = status === 'PEN' ? (_a = m.score.penalties) !== null && _a !== void 0 ? _a : null : null;
    // football-data.org adds shootout goals to fullTime; take them out again.
    const minus = (full, pen) => full === null ? null : full - (pens ? pen !== null && pen !== void 0 ? pen : 0 : 0);
    return {
        id: `fd${m.id}`, utc: m.utcDate, status, minute: (_b = m.minute) !== null && _b !== void 0 ? _b : null,
        stage: stageLabel(m.stage, m.matchday),
        home: `fd${m.homeTeam.id}`, away: `fd${m.awayTeam.id}`,
        score: [minus(m.score.fullTime.home, pens === null || pens === void 0 ? void 0 : pens.home), minus(m.score.fullTime.away, pens === null || pens === void 0 ? void 0 : pens.away)],
        ht: [m.score.halfTime.home, m.score.halfTime.away],
        pen: pens ? [pens.home, pens.away] : null,
        winner: m.score.winner === 'HOME_TEAM' ? 'home' : m.score.winner === 'AWAY_TEAM' ? 'away' : null,
    };
}
function toSeason(matches) {
    var _a;
    var _b;
    const teams = {};
    const usable = matches.filter(hasTeams);
    for (const m of usable)
        for (const t of [m.homeTeam, m.awayTeam])
            (_a = teams[_b = `fd${t.id}`]) !== null && _a !== void 0 ? _a : (teams[_b] = teamRef(t));
    return { teams, matches: usable.map(toStoredMatch) };
}
// ── Matchday docs ────────────────────────────────────────────────────────────
function docTeam(t, score) {
    return { id: t.id, name: t.name, short: t.short, initial: t.tla, color: '#3a3a48', crest: t.crest || undefined, score };
}
function buildCompetitions(date, seasons) {
    var _a;
    const out = [];
    for (const league of apiFootballFetch_1.LEAGUE_LIST) {
        const season = seasons[league.code];
        const matches = (_a = season === null || season === void 0 ? void 0 : season.matches.filter(m => m.utc.startsWith(date))) !== null && _a !== void 0 ? _a : [];
        if (matches.length === 0)
            continue;
        matches.sort((a, b) => a.utc.localeCompare(b.utc));
        out.push({
            id: league.code, name: league.name, country: league.country, short: league.short, flag: league.flag,
            stage: matches[0].stage || undefined,
            matches: matches.map((m) => ({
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
function pickFeatured(comps) {
    const all = comps.flatMap(c => c.matches.map(m => ({ c, m })));
    for (const test of [(s) => LIVE.has(s), (s) => s === 'SCHEDULED', (s) => DONE.has(s)]) {
        const group = all.filter(x => test(x.m.status)).sort((a, b) => { var _a, _b; return ((_a = TIER[b.c.id]) !== null && _a !== void 0 ? _a : 0) - ((_b = TIER[a.c.id]) !== null && _b !== void 0 ? _b : 0); });
        if (group.length > 0)
            return Object.assign(Object.assign({}, group[0].m), { competition: group[0].c.name });
    }
    return null;
}
/** 5 min around live matches, 30 min otherwise. */
function nextFetch(comps, now) {
    const busy = comps.filter(c => FD_SET.has(c.id)).flatMap(c => c.matches).some(m => {
        var _a;
        if (LIVE.has(m.status))
            return true;
        const t = Date.parse((_a = m.kickoffIso) !== null && _a !== void 0 ? _a : '');
        return m.status === 'SCHEDULED' && t < now + 10 * MIN && t > now - 4 * HOUR;
    });
    return now + (busy ? 5 : 30) * MIN;
}
/**
 * Combine football-data.org competitions with whatever another source stored
 * for the remaining ones. Each competition has exactly one source.
 */
function mergeDoc(date, fd, existing, now) {
    var _a, _b, _c, _d, _e;
    const others = ((_a = existing === null || existing === void 0 ? void 0 : existing.competitions) !== null && _a !== void 0 ? _a : []).filter(c => !FD_SET.has(c.id));
    const order = new Map(apiFootballFetch_1.LEAGUE_LIST.map((l, i) => [l.code, i]));
    const competitions = [...fd, ...others].sort((a, b) => { var _a, _b; return ((_a = order.get(a.id)) !== null && _a !== void 0 ? _a : 99) - ((_b = order.get(b.id)) !== null && _b !== void 0 ? _b : 99); });
    const today = new Date(now).toISOString().slice(0, 10);
    const staleBrief = !(existing === null || existing === void 0 ? void 0 : existing.aiBrief) || /^(No matches scheduled|Unable to generate)/.test(existing.aiBrief);
    return Object.assign(Object.assign({}, existing), { competitions, featured: (_c = (_b = pickFeatured(fd)) !== null && _b !== void 0 ? _b : existing === null || existing === void 0 ? void 0 : existing.featured) !== null && _c !== void 0 ? _c : null, hadErrors: false, hasLive: fd.some(c => c.matches.some(m => LIVE.has(m.status))), fetchedAt: now, nextFetchAfter: date === today ? nextFetch(fd, now) : now + (date < today ? DAY : 6 * HOUR), aiBrief: staleBrief ? null : (_d = existing === null || existing === void 0 ? void 0 : existing.aiBrief) !== null && _d !== void 0 ? _d : null, aiBriefGeneratedAt: staleBrief ? 0 : (_e = existing === null || existing === void 0 ? void 0 : existing.aiBriefGeneratedAt) !== null && _e !== void 0 ? _e : 0 });
}
async function loadSeasons() {
    const db = (0, adminInit_1.getDb)();
    const snaps = await db.getAll(...exports.FD_CODES.map(c => db.collection('fdMatches').doc(c)));
    const out = {};
    for (const s of snaps)
        if (s.exists)
            out[s.id] = JSON.parse(s.data().json);
    return out;
}
async function writeDays(dates, seasons) {
    const db = (0, adminInit_1.getDb)();
    for (let i = 0; i < dates.length; i += 20) {
        const refs = dates.slice(i, i + 20).map(d => db.collection('matchdays').doc(d));
        const snaps = await db.getAll(...refs);
        const batch = db.batch();
        snaps.forEach(s => batch.set(s.ref, mergeDoc(s.id, buildCompetitions(s.id, seasons), s.exists ? s.data() : null, Date.now())));
        await batch.commit();
    }
}
/** Build one date on request, from stored data only. False if out of range. */
async function buildDay(date) {
    const offset = Date.parse(date) - Date.now();
    if (date < BACKFILL_FROM || offset > 200 * DAY)
        return false;
    const seasons = await loadSeasons();
    if (Object.keys(seasons).length === 0)
        return false;
    await writeDays([date], seasons);
    return true;
}
/** Fresh data for today (1 API call), or the stored day if the call fails. */
async function fetchToday(date, key, existing) {
    var _a, _b, _c, _d;
    const now = Date.now();
    // dateTo is exclusive.
    const next = new Date(Date.parse(date) + DAY).toISOString().slice(0, 10);
    const data = await fdGet(`/matches?dateFrom=${date}&dateTo=${next}`, key);
    if (!data) {
        return Object.assign(Object.assign({}, mergeDoc(date, (_a = existing === null || existing === void 0 ? void 0 : existing.competitions.filter(c => FD_SET.has(c.id))) !== null && _a !== void 0 ? _a : [], existing, now)), { hadErrors: true, nextFetchAfter: now + RETRY_MS });
    }
    const byComp = {};
    for (const m of data.matches) {
        const code = (_c = (_b = m.competition) === null || _b === void 0 ? void 0 : _b.code) !== null && _c !== void 0 ? _c : '';
        if (FD_SET.has(code))
            ((_d = byComp[code]) !== null && _d !== void 0 ? _d : (byComp[code] = [])).push(m);
    }
    const seasons = Object.fromEntries(Object.entries(byComp).map(([c, ms]) => [c, toSeason(ms)]));
    return mergeDoc(date, buildCompetitions(date, seasons), existing, now);
}
function dateRange(from, to) {
    const out = [];
    for (let t = Date.parse(from); t <= Date.parse(to); t += DAY)
        out.push(new Date(t).toISOString().slice(0, 10));
    return out;
}
async function syncCompetition(code, key, withTeams) {
    var _a, _b;
    const db = (0, adminInit_1.getDb)();
    const season = await fdGet(`/competitions/${code}/matches`, key);
    if (!((_a = season === null || season === void 0 ? void 0 : season.matches) === null || _a === void 0 ? void 0 : _a.length))
        return { ok: false, teams: false };
    await db.collection('fdMatches').doc(code).set({ json: JSON.stringify(toSeason(season.matches)), at: Date.now() });
    const [table, scorers] = [
        await fdGet(`/competitions/${code}/standings`, key),
        await fdGet(`/competitions/${code}/scorers?limit=20`, key),
    ];
    const update = { at: Date.now() };
    if (table === null || table === void 0 ? void 0 : table.standings) {
        update.info = JSON.stringify({ area: table.area, competition: table.competition, season: table.season });
        update.standings = JSON.stringify(table.standings.filter(s => s.type === 'TOTAL').map(s => ({
            group: s.group, rows: s.table.map((_a) => {
                var { team } = _a, r = __rest(_a, ["team"]);
                return (Object.assign(Object.assign({}, r), { team: teamRef(team) }));
            }),
        })));
    }
    if (scorers === null || scorers === void 0 ? void 0 : scorers.scorers) {
        update.scorers = JSON.stringify(scorers.scorers.map(s => (Object.assign(Object.assign({}, s), { player: { name: s.player.name, nationality: s.player.nationality }, team: teamRef(s.team) }))));
    }
    await db.collection('fdComps').doc(code).set(update, { merge: true });
    let teamsOk = false;
    if (withTeams) {
        const teams = await fdGet(`/competitions/${code}/teams`, key);
        if ((_b = teams === null || teams === void 0 ? void 0 : teams.teams) === null || _b === void 0 ? void 0 : _b.length) {
            await db.collection('fdTeams').doc(code).set({ at: Date.now(), json: JSON.stringify(teams.teams.map(t => {
                    var _a, _b;
                    return (Object.assign(Object.assign({}, teamRef(t)), { founded: t.founded, venue: t.venue, website: t.website, coach: ((_a = t.coach) === null || _a === void 0 ? void 0 : _a.name) ? { name: t.coach.name, nationality: t.coach.nationality } : null, squad: ((_b = t.squad) !== null && _b !== void 0 ? _b : []).map(p => ({ id: p.id, name: p.name, position: p.position, dob: p.dateOfBirth })) }));
                })) });
            teamsOk = true;
        }
    }
    return { ok: Boolean(table && scorers), teams: teamsOk };
}
/** One step per scheduler run: sync the most overdue competition, then rebuild days when due. */
async function syncStep(key) {
    var _a, _b, _c, _d, _e, _f, _g;
    const ref = (0, adminInit_1.getDb)().collection('fdMeta').doc('sync');
    const state = ((_a = (await ref.get()).data()) !== null && _a !== void 0 ? _a : {});
    const now = Date.now();
    const next = (_b = state.next) !== null && _b !== void 0 ? _b : {}, teamsAt = (_c = state.teamsAt) !== null && _c !== void 0 ? _c : {}, synced = (_d = state.synced) !== null && _d !== void 0 ? _d : {};
    const code = [...exports.FD_CODES].sort((a, b) => { var _a, _b; return ((_a = next[a]) !== null && _a !== void 0 ? _a : 0) - ((_b = next[b]) !== null && _b !== void 0 ? _b : 0); })[0];
    if (((_e = next[code]) !== null && _e !== void 0 ? _e : 0) <= now) {
        const r = await syncCompetition(code, key, now - ((_f = teamsAt[code]) !== null && _f !== void 0 ? _f : 0) > TEAMS_SYNC_MS);
        next[code] = now + (r.ok ? COMP_SYNC_MS : RETRY_MS);
        if (r.teams)
            teamsAt[code] = now;
        if (r.ok)
            synced[code] = true;
        await ref.set({ next, teamsAt, synced }, { merge: true });
        console.log(`[fd] synced ${code} ok=${r.ok} teams=${r.teams}`);
    }
    if (!exports.FD_CODES.every(c => synced[c]))
        return; // first load still running
    const today = new Date(now).toISOString().slice(0, 10);
    const plus = (days) => new Date(now + days * DAY).toISOString().slice(0, 10);
    if (!state.backfilled) {
        await writeDays(dateRange(BACKFILL_FROM, plus(14)).filter(d => d !== today), await loadSeasons());
        await ref.set({ backfilled: true, nearAt: now }, { merge: true });
        console.log('[fd] backfill done');
    }
    else if (now - ((_g = state.nearAt) !== null && _g !== void 0 ? _g : 0) > HOUR) {
        // Finishes yesterday's late matches and keeps next week's schedule current.
        await writeDays(dateRange(plus(-2), plus(7)).filter(d => d !== today), await loadSeasons());
        await ref.set({ nearAt: now }, { merge: true });
    }
}
//# sourceMappingURL=fd.js.map