/** GET /api/team-fixtures/:id: a team's recent and upcoming matches (Following page). */
import { NextRequest, NextResponse } from 'next/server';
import { getFdTeam } from '@/lib/serverApi/fdData';
import { isRateLimited } from '@/lib/serverApi/rateLimit';
import { currentTeamId } from '@/lib/teamIdMap';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ teamId: string }> }) {
  if (await isRateLimited()) return NextResponse.json(null, { status: 429 });
  const teamId = currentTeamId((await params).teamId);
  const team = await getFdTeam(teamId);
  if (!team) return NextResponse.json(null, { status: 404 });
  return NextResponse.json({ teamId, recent: team.recentMatches, upcoming: team.upcomingMatches });
}
