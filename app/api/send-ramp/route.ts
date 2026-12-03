import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { loadRamp, evaluateRamp } from '@/lib/send-ramp'
import { getGmailAccessToken } from '@/lib/dmarc/gmail-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Ramp state for Gmail sending (lib/send-ramp.ts). GET shows it. POST ?resume=1 clears a pause and sets the resume
// point (problems older than it stop counting); only after the cause is understood. POST, so a link preview or
// scanner can never resume sending. Reached with the cron secret (middleware) or the admin password.
// ?check=1 also runs the full health evaluation (mailbox scan, caps), exactly as a send run would before sending.
// It can pause the ramp if a rule is broken, which is the point.
export async function GET(req: NextRequest) {
  try {
    const sb = getSupabaseAdmin()
    if (req.nextUrl.searchParams.get('check') === '1') {
      const t0 = Date.now()
      const status = await evaluateRamp(sb, await getGmailAccessToken())
      return NextResponse.json({ sendVia: process.env.SEND_VIA ?? 'brevo', ms: Date.now() - t0, status })
    }
    return NextResponse.json({ sendVia: process.env.SEND_VIA ?? 'brevo', ramp: await loadRamp(sb) })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  if (req.nextUrl.searchParams.get('resume') !== '1') return NextResponse.json({ error: 'use ?resume=1' }, { status: 400 })
  const sb = getSupabaseAdmin()
  try {
    const now = new Date().toISOString()
    const { error } = await sb.from('send_ramp').update({ paused_at: null, pause_reason: null, resumed_at: now, updated_at: now }).eq('id', 1)
    if (error) throw new Error(error.message)
    return NextResponse.json({ resumed: true, ramp: await loadRamp(sb) })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
