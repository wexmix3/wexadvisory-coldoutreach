import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { hiringRunFailed, runHiringFindings } from '@/lib/job-posting-fetch'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  return req.headers.get('authorization') === `Bearer ${secret}`
}

// Daily, before send-scheduled: re-reads the public job posting each queued "Hiring service firms" first email quotes.
// Free (LinkedIn's public job page). Answers 500 when nothing could be checked or most checks errored, so LinkedIn
// blocking us never reads as "nothing to do".
export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  try {
    const r = await runHiringFindings(getSupabaseAdmin())
    return NextResponse.json(r, { status: hiringRunFailed(r) ? 500 : 200 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
