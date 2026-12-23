/**
 * GET /api/af/* — narrow, budgeted read access to api-football for client code
 * (the Following page's team fixtures and the Studio's date fallback).
 *
 * This used to forward ANY request to an open Cloud Function proxy that spent
 * quota with no cache, limit or accounting. Now only the listed query shapes
 * are accepted, and they go through fetchAF() like everything else.
 */
import { NextRequest, NextResponse } from 'next/server';
import { fetchAF } from '@/lib/serverApi/config';
import { isRateLimited } from '@/lib/serverApi/rateLimit';

const ALLOWED = [
  /^\/fixtures\?team=\d{1,8}&(last|next)=\d{1,2}$/,
  /^\/fixtures\?date=\d{4}-\d{2}-\d{2}$/,
];

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  const { path } = await params;
  const upstream = `/${path.join('/')}${req.nextUrl.search}`;
  if (!ALLOWED.some(re => re.test(upstream))) {
    return NextResponse.json({ errors: { path: 'not available' }, response: [] }, { status: 404 });
  }
  if (await isRateLimited()) {
    return NextResponse.json({ errors: { rateLimit: 'too many requests' }, response: [] }, { status: 429 });
  }
  const res = await fetchAF(upstream, 24 * 3600);
  return NextResponse.json(await res.json(), { status: res.status });
}
