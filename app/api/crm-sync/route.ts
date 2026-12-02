import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { syncNotionCrm } from '@/lib/notion-crm-sync'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// On-demand Notion CRM sync (lib/notion-crm-sync.ts). The weekday daily-status email runs the same sync after the
// hand-sent pitch sync. ?apply=0 is a dry run that writes nothing. Reached with the cron secret (middleware) or
// the admin password, like /api/manual-sync.
export async function GET(req: NextRequest) {
  const apply = req.nextUrl.searchParams.get('apply') !== '0'
  try {
    const r = await syncNotionCrm(getSupabaseAdmin(), apply)
    return NextResponse.json({ applied: apply, ...r })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
