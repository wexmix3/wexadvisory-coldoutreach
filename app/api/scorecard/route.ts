import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { buildScorecard, buildScorecardReport, scorecardSubject, type ScoreProspect, type ScoreRun, type ScoreSend, type SearchDay } from '@/lib/scorecard'
import { renderReportHtml, renderReportText } from '@/lib/report-email'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

// Monday cold-email scorecard (replaces the Saturday weekly-learning email, which ranked by open rate: always 0 for
// plain-text Gmail sends). Rules live in lib/scorecard.ts. ?preview=1 returns the HTML and sends nothing.
// ?campaign=<name> scores another campaign (default: Shopify brands). Fails loudly: any read error is a 500.
// Reached with the cron secret or the admin password (proxy.ts), like /api/crm-sync.

const DEFAULT_CAMPAIGN = 'Shopify brands'
const TO = 'max@wexadvisory.com'

async function readAll<T>(q: (from: number) => PromiseLike<{ data: unknown[] | null; error: { message: string } | null }>, what: string): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await q(from)
    if (error) throw new Error(`${what} read failed: ${error.message}`)
    out.push(...((data ?? []) as T[]))
    if ((data ?? []).length < 1000) return out
  }
}

export async function GET(req: NextRequest) {
  const preview = req.nextUrl.searchParams.get('preview') === '1'
  const campaign = req.nextUrl.searchParams.get('campaign') || DEFAULT_CAMPAIGN
  const sb = getSupabaseAdmin()

  try {
    const ps = await readAll<ScoreProspect>((from) => sb.from('prospects')
      .select('id,status,industry,source_keyword,initial_sent_at,replied_at,unsubscribed_at,reply_category,crm_stage')
      .eq('campaign', campaign).order('id').range(from, from + 999), 'prospects')
    const ids = ps.map((p) => p.id)
    const sends: ScoreSend[] = []
    for (let i = 0; i < ids.length; i += 100) { // chunked so the id list never outgrows the request URL
      sends.push(...await readAll<ScoreSend>((from) => sb.from('email_log').select('prospect_id,template_type,status,sent_at,finding_kind')
        .in('prospect_id', ids.slice(i, i + 100)).order('sent_at').range(from, from + 999), 'email_log'))
    }
    const runs = await readAll<ScoreRun>((from) => sb.from('prospecting_run').select('ran_at,searches,added,reasons,judge_calls,judge_rejected')
      .eq('campaign', campaign).order('ran_at', { ascending: false }).range(from, from + 999), 'prospecting_run')
    const log = await readAll<{ ran_at: string; founders: number; candidates: number; imported: number }>((from) =>
      sb.from('prospect_search_log').select('ran_at,founders,candidates,imported').order('ran_at').range(from, from + 999), 'prospect_search_log')
    const byDay = new Map<string, SearchDay>()
    for (const r of log) {
      const day = new Date(r.ran_at).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
      const d = byDay.get(day) ?? { day, searches: 0, founders: 0, candidates: 0, imported: 0 }
      d.searches++; d.founders += r.founders; d.candidates += r.candidates; d.imported += r.imported
      byDay.set(day, d)
    }
    const searchDays = [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, 6)

    const s = buildScorecard(ps, sends, runs)
    const report = buildScorecardReport(campaign, s, searchDays)
    const subject = scorecardSubject(s)
    const html = renderReportHtml(report)
    if (preview) return new NextResponse(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Subject': encodeURIComponent(subject) } })

    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey || apiKey.startsWith('re_your')) throw new Error('RESEND_API_KEY not configured')
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Max Wexley <maxwexley@wexadvisory.com>', to: TO, subject, html, text: renderReportText(report) }),
    })
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`)
    return NextResponse.json({ sent: true, subject, funnel: s.funnel, kill: s.kill })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
