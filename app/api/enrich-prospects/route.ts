import { NextRequest, NextResponse } from 'next/server'
import { tasks } from '@trigger.dev/sdk'
import type { enrichProspectsTask } from '@/trigger/enrich-prospects'
import { GENERIC_SENDING } from '@/lib/campaign-routing'

export const dynamic = 'force-dynamic'
export const maxDuration = 10

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  return req.headers.get('authorization') === `Bearer ${secret}`
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  // Generic campaign is off (lib/campaign-routing.ts GENERIC_SENDING, Max 2026-12-05/06): don't spend Hunter, Firecrawl,
  // Places or Claude on prospects that will never be emailed. Flip GENERIC_SENDING to switch this job back on.
  if (!GENERIC_SENDING) return NextResponse.json({ skipped: 'generic campaign off (GENERIC_SENDING=false)' })

  const run = await tasks.trigger<typeof enrichProspectsTask>('enrich-prospects', {})
  return NextResponse.json({ triggered: true, runId: run.id })
}
