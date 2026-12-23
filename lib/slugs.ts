/**
 * SEO slug helpers for match and team URLs.
 *
 * Canonical URL shapes (id always LAST, so parsing is trivial and the slug
 * text is free to change without breaking anything):
 *   /en/match/arsenal-vs-chelsea-2026-07-01-1435553
 *   /en/team/arsenal-42
 *
 * The dynamic segments are still [matchId]/[teamId]; the page parses the
 * trailing numeric id, fetches by id, then 308-redirects to the canonical
 * slugged path when the incoming segment doesn't match (covers the legacy
 * bare-id URLs Google already has, and any stale/renamed slugs).
 *
 * Client-safe: pure string functions, no server imports (MatchRow/HomePage
 * are client components).
 */

/** "Bayern München" → "bayern-munchen"; safe for any unicode team name. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')                    // split accented chars into base + mark
    .replace(/[\u0300-\u036f]/g, '') // drop combining marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')       // everything else → dash
    .replace(/^-+|-+$/g, '')           // trim dashes
    .slice(0, 60);                     // keep URLs sane for long names
}

/** Canonical match path: /en/match/{home}-vs-{away}-{YYYY-MM-DD}-{id} */
export function matchPath(
  id: string | number,
  homeName?: string | null,
  awayName?: string | null,
  utcDate?: string | null,
): string {
  const home = homeName ? slugify(homeName) : '';
  const away = awayName ? slugify(awayName) : '';
  const date = utcDate ? utcDate.slice(0, 10) : '';
  const parts = [home && away ? `${home}-vs-${away}` : home || away, date, String(id)]
    .filter(Boolean);
  return `/en/match/${parts.join('-')}`;
}

/** Canonical team path: /en/team/{name}-{id} */
export function teamPath(id: string | number, teamName?: string | null): string {
  const slug = teamName ? slugify(teamName) : '';
  return `/en/team/${slug ? `${slug}-${id}` : String(id)}`;
}

/** decodeURIComponent that never throws (malformed %-sequences → input as-is). */
export function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extracts the id from a slugged (or bare) segment. Ids from football-data.org
 * carry an "fd" prefix; plain numbers are archived api-football ids:
 *   "arsenal-fd57"                          → "fd57"
 *   "arsenal-vs-chelsea-2026-07-01-1435553" → "1435553"
 *   "1435553"                               → "1435553"
 * Returns null when the segment doesn't end in digits (garbage URLs → 404).
 */
export function extractIdFromSlug(segment: string): string | null {
  const m = safeDecode(segment).match(/(?:^|-)((?:fd)?\d+)$/);
  return m ? m[1] : null;
}
