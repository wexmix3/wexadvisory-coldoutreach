import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { OWNER_TAG } from '@/lib/owner-finder'
import { REAPPROACH_TAG } from '@/lib/reapproach'
import { getGmailAccessToken } from '@/lib/dmarc/gmail-auth'
import { syncManualPitches, manualSummaryLines, MANUAL_LOG_PREFIX } from '@/lib/manual-sync'
import { syncNotionCrm } from '@/lib/notion-crm-sync'
import { loadRamp } from '@/lib/send-ramp'
import { STAGES } from '@/lib/send-ramp-rules'
import { renderReportHtml, renderReportText } from '@/lib/report-email'
import { buildDailyReport, dailySubject, type DailyEmailInput, type Supply } from '@/lib/daily-report'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

type LogRow = {
  template_type: string
  status: string
  sent_at: string
}

// Same rules and defaults as send-scheduled.
const MIN_FIT_SCORE = Number(process.env.MIN_FIT_SCORE ?? 50)

async function sendNotificationEmail(i: DailyEmailInput): Promise<void> {
  const apiKey = process.env.RESEND_CONFIRMATION_API_KEY
  if (!apiKey) throw new Error('RESEND_CONFIRMATION_API_KEY not configured')
  const report = buildDailyReport(i)

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Max Wexley <maxwexley@wexadvisory.com>',
      to: 'maxwexley@wexadvisory.com',
      subject: dailySubject(i),
      html: renderReportHtml(report),
      text: renderReportText(report),
    }),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error((err as { message?: string }).message ?? 'Resend error')
  }
}

export async function GET(req: NextRequest) {
  const sb = getSupabaseAdmin()
  const notify = req.nextUrl.searchParams.get('notify') === 'true'

  const todayUtc = new Date()
  todayUtc.setUTCHours(0, 0, 0, 0)
  const todayStr = todayUtc.toISOString()

  const { data, error } = await sb
    .from('email_log')
    .select('template_type, status, sent_at, resend_id')
    .gte('sent_at', todayStr)
    .order('sent_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // Hand-sent Gmail pitches are logged too (resend_id "gmail:<id>"); they are not tool sends, so they must not
  // count here or they would hide the "No sends today" alarm.
  const logs = ((data ?? []) as (LogRow & { resend_id: string | null })[]).filter((l) => !(l.resend_id ?? '').startsWith(MANUAL_LOG_PREFIX))

  const total_sent = logs.filter((l) => l.status === 'sent').length
  const total_failed = logs.filter((l) => l.status === 'failed').length
  const last_sent_at = logs.find((l) => l.status === 'sent')?.sent_at ?? null
  const date = todayStr.slice(0, 10)

  const templateTypes = ['initial', 'followup1', 'followup2']
  const by_template = templateTypes.map((type) => ({
    template_type: type,
    sent: logs.filter((l) => l.template_type === type && l.status === 'sent').length,
    failed: logs.filter((l) => l.template_type === type && l.status === 'failed').length,
  }))

  const { data: addedRows, error: addedErr } = await sb
    .from('prospects')
    .select('contact_name, hunter_confidence')
    .gte('created_at', todayStr)
  if (addedErr) return NextResponse.json({ error: addedErr.message }, { status: 500 })

  const { count: readyCount, error: readyErr } = await sb
    .from('prospects')
    .select('id', { count: 'exact', head: true })
    .eq('status', 'queued')
    .gte('fit_score', MIN_FIT_SCORE)
    .neq('contact_name', '')
  if (readyErr) return NextResponse.json({ error: readyErr.message }, { status: 500 })

  // The owner finder tags every prospect it searches with "[owner-finder YYYY-MM-DD] ..." (lib/owner-finder.ts).
  const { data: ownerRows, error: ownerErr } = await sb
    .from('prospects')
    .select('notes')
    .ilike('notes', `%${OWNER_TAG} ${date}]%`)
  if (ownerErr) return NextResponse.json({ error: ownerErr.message }, { status: 500 })
  const ownerNotes = (ownerRows ?? []).map((r: { notes: string | null }) => r.notes ?? '')

  // lib/reapproach.ts tags each old business it checks, and each owner row it queues, with "[reapproach YYYY-MM-DD]".
  const { data: reRows, error: reErr } = await sb
    .from('prospects')
    .select('notes, status')
    .ilike('notes', `%${REAPPROACH_TAG} ${date}]%`)
  if (reErr) return NextResponse.json({ error: reErr.message }, { status: 500 })
  const reNotes = (reRows ?? []).map((r: { notes: string | null }) => r.notes ?? '')
  const reTag = `${REAPPROACH_TAG} ${date}]`

  const added = (addedRows ?? []) as { contact_name: string | null; hunter_confidence: number | null }[]
  const supply: Supply = {
    added_today: added.length,
    added_today_named: added.filter((r) => r.contact_name?.trim()).length,
    added_today_from_hunter: added.filter((r) => (r.hunter_confidence ?? 0) >= 50).length,
    ready_to_send: readyCount ?? 0,
    owner_searched: ownerNotes.length,
    owner_found: ownerNotes.filter((n) => n.includes(`${OWNER_TAG} ${date}] found`)).length,
    reapproach_checked: reNotes.filter((n) => n.includes(`${reTag} excluded`) || n.includes(`${reTag} candidate`) || n.includes(`${reTag} no senior`)).length,
    reapproach_candidates: reNotes.filter((n) => n.includes(`${reTag} candidate`)).length,
    reapproach_queued: reNotes.filter((n) => n.includes(`${reTag} found`)).length,
  }

  const payload = { date, total_sent, total_failed, by_template, last_sent_at, supply }

  if (notify) {
    // Hand-sent Gmail pitches (lib/manual-sync.ts): sync them now so this email carries their state. A failure
    // goes into the subject and body, and the route returns 500, so it is never silent.
    // Capped at 25 s so a slow Gmail can never stop this email from going out (maxDuration 60).
    const manual: DailyEmailInput['manual'] = { text: '', failed: false, newReply: false }
    try {
      const rows = await Promise.race([
        (async () => syncManualPitches(sb, await getGmailAccessToken(), true))(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out after 25 s')), 25_000)),
      ])
      manual.text = manualSummaryLines(rows)
      manual.rows = rows
      manual.newReply = rows.some((r) => r.new_reply)
    } catch (err) {
      manual.failed = true
      manual.text = `Hand-sent pitch sync FAILED: ${err instanceof Error ? err.message : 'Unknown'}`
    }
    // Notion CRM (lib/notion-crm-sync.ts): runs after the pitch sync so today's sends and replies are in it.
    // Same rule: a failure goes into the subject and the route returns 500. Capped at 20 s.
    // Gmail sending ramp (lib/send-ramp.ts): state line in the body; a pause goes into the subject.
    let rampPaused = false
    let ramp: DailyEmailInput['ramp']
    if (process.env.SEND_VIA === 'gmail') {
      try {
        const r = await loadRamp(sb)
        const s = STAGES[r.stage - 1]
        rampPaused = !!r.paused_at
        ramp = { paused: rampPaused, line: r.paused_at ? `Gmail sending paused since ${r.paused_at.slice(0, 10)}: ${r.pause_reason}` : `Stage ${r.stage} of 4 (${s.lo} to ${s.hi} a day), since ${r.stage_started_on}` }
      } catch (err) {
        rampPaused = true
        ramp = { paused: true, line: `Gmail warm-up state could not be read: ${err instanceof Error ? err.message : 'Unknown'}` }
      }
    }
    const crm: DailyEmailInput['crm'] = { text: '', failed: false, rampPaused }
    try {
      const r = await Promise.race([
        syncNotionCrm(sb, true),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out after 20 s')), 20_000)),
      ])
      crm.text = r.summary
      crm.result = r
    } catch (err) {
      crm.failed = true
      crm.text = `Notion CRM sync FAILED: ${err instanceof Error ? err.message : 'Unknown'}`
    }
    try {
      await sendNotificationEmail({ total_sent, total_failed, by_template, last_sent_at, date, supply, manual, crm, ramp })
      if (manual.failed || crm.failed) return NextResponse.json({ ...payload, notified: true, manual_sync_error: manual.failed ? manual.text : undefined, crm_sync_error: crm.failed ? crm.text : undefined }, { status: 500 })
      return NextResponse.json({ ...payload, notified: true, ramp: ramp?.line, manual: manual.text, crm: crm.text })
    } catch (err) {
      return NextResponse.json(
        { ...payload, notified: false, notify_error: err instanceof Error ? err.message : 'Unknown' },
        { status: 500 }
      )
    }
  }

  return NextResponse.json(payload)
}
