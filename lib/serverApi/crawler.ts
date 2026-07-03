/**
 * Crawler detection shared by the detail pages.
 *
 * Crawlers get the SAME content as humans — never less (that would shrink what
 * Google can index) — but their renders read api-football data at LONGER
 * freshness windows ("crawl TTLs") and skip the live/hot overrides. A bot
 * doesn't need 2–5-minute-fresh standings; letting it accept hours-old cache
 * turns most crawl traffic into pure Firestore reads. The crawler walking the
 * match/team graph is the main daily-budget spender (see README §7).
 */

import 'server-only';
import { headers } from 'next/headers';

const CRAWLER_RE = /bot|crawl|spider|slurp|bingpreview|facebookexternalhit|slackbot|whatsapp|telegrambot|discordbot|embedly|pinterest/i;

export async function isCrawler(): Promise<boolean> {
  const ua = (await headers()).get('user-agent') ?? '';
  return CRAWLER_RE.test(ua);
}
