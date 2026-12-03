import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { loadRamp } from '@/lib/send-ramp'

export const dynamic = 'force-dynamic'

// Ramp state for Gmail sending (lib/send-ramp.ts). GET shows it; ?resume=1 clears a pause (only after the cause is
// understood). Reached with the cron secret (middleware) or the admin password.
export async function GET(req: NextRequest) {
  const sb = getSupabaseAdmin()
  try {
    if (req.nextUrl.searchParams.get('resume') === '1') {
      const { error } = await sb.from('send_ramp').update({ paused_at: null, pause_reason: null, updated_at: new Date().toISOString() }).eq('id', 1)
      if (error) throw new Error(error.message)
    }
    return NextResponse.json({ sendVia: process.env.SEND_VIA ?? 'brevo', ramp: await loadRamp(sb) })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
