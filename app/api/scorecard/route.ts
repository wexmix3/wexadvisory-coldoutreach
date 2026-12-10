import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { buildScorecard, MIN_N, KILL_AT, KILL_PER_100, type Row, type Scorecard, type ScoreProspect, type ScoreRun, type ScoreSend } from '@/lib/scorecard'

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

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const OPENER: Record<string, string> = { sold_out: 'products sold out', sizes_out: 'sizes or options sold out', none: 'no finding', unknown: 'not recorded' }
const DOT = ' &middot; '
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 1000) / 10}%` : '-')
const TD = 'padding:4px 10px;border-bottom:1px solid #eee'
const TH = `${TD};text-align:left;background:#f5f5f5`

function table(title: string, rows: Row[]): string {
  if (!rows.length) return ''
  const body = rows.map((r) => `<tr><td style="${TD}">${esc(r.key)}</td><td style="${TD}">${r.emailed}</td><td style="${TD}">${r.replies} (${pct(r.replies, r.emailed)})</td><td style="${TD}">${r.interested} (${pct(r.interested, r.emailed)})</td><td style="${TD};color:#888">${r.directional ? `directional until n&ge;${MIN_N}` : ''}</td></tr>`).join('')
  return `<h3>${title}</h3><table style="border-collapse:collapse;font-size:13px"><tr><th style="${TH}"></th><th style="${TH}">First emails (n)</th><th style="${TH}">Replied</th><th style="${TH}">Interested</th><th style="${TH}"></th></tr>${body}</table>`
}

type SearchDay = { day: string; searches: number; founders: number; candidates: number; imported: number }

function readLines(s: Scorecard, searchDays: SearchDay[]): string[] {
  const out: string[] = []
  const k = s.kill
  if (k.met) out.push(`<b>Kill rule met:</b> ${k.interested} interested in ${k.emailed} first emails (${k.per100} per 100, rule is under ${KILL_PER_100}). Stop this campaign or change the offer.`)
  else if (k.evaluated) out.push(`Kill rule passed at ${k.emailed} first emails: ${k.per100} interested per 100 (needs ${KILL_PER_100}+). Keep going.`)
  else out.push(`${k.emailed} of ${KILL_AT} first emails sent. The kill rule is read at ${KILL_AT}${k.weeksLeft != null ? ` (about ${k.weeksLeft} week${k.weeksLeft === 1 ? '' : 's'} at last week's pace of ${s.sentLast7})` : ' (nothing sent in the last 7 days)'}. Until then: ${k.interested} interested so far.`)
  const splits = [...s.byCategory, ...s.byOpener, ...s.byKeyword]
  if (splits.every((r) => r.directional)) out.push(`Every split below is under ${MIN_N} first emails, so none of them is a signal yet. Don't change the email based on them.`)
  if (s.meanings.untagged) out.push(`<b>${s.meanings.untagged} repl${s.meanings.untagged === 1 ? 'y is' : 'ies are'} untagged</b> (the automatic read failed). Read ${s.meanings.untagged === 1 ? 'it' : 'them'} in Gmail and set the Notion stage.`)
  if (s.meanings.unclear) out.push(`${s.meanings.unclear} repl${s.meanings.unclear === 1 ? 'y' : 'ies'} the automatic read called unclear: worth a look in Gmail.`)
  const bounceRate = s.funnel.emailed ? s.funnel.bounced / s.funnel.emailed : 0
  if (bounceRate > 0.03) out.push(`<b>Bounce rate ${pct(s.funnel.bounced, s.funnel.emailed)}</b> is above 3%: sender reputation risk. Check the email-finding step.`)
  const lastRun = s.prospecting.runs[0]
  if (lastRun && lastRun.added < 10) out.push(`Last prospecting run added ${lastRun.added} (the send ramp needs 10 a week).`)
  if (!lastRun && !searchDays.length) out.push('No prospecting runs recorded yet.')
  return out
}

function renderScorecard(campaign: string, s: Scorecard, searchDays: SearchDay[], now = new Date()): { subject: string; html: string } {
  const f = s.funnel
  const funnel = [
    ['Found (in the campaign)', f.found], ['Held at review', f.held], ['Queued', f.queued], ['Emailed (first email)', f.emailed],
    ['Replied', f.replied], ['Interested', f.interested], ['Proposal or later (Notion)', f.deals],
  ].map(([k, v]) => `<tr><td style="${TD}">${k}</td><td style="${TD};text-align:right"><b>${v}</b></td></tr>`).join('')
  const m = s.meanings
  const meanings = `Interested ${m.interested}${DOT}not interested ${m.not_interested}${DOT}wrong person ${m.wrong_person}${DOT}auto-reply ${m.auto_reply}${DOT}unclear ${m.unclear}${DOT}untagged ${m.untagged}`
  const steps = s.byStep.map((x) => `<tr><td style="${TD}">${x.step}</td><td style="${TD}">${x.sent}</td><td style="${TD}">${x.replies} (${pct(x.replies, x.sent)})</td></tr>`).join('')
  const runs = s.prospecting.runs.length
    ? s.prospecting.runs.map((r) => `<tr><td style="${TD}">${r.day}</td><td style="${TD}">${r.searches}</td><td style="${TD}">${r.added}</td><td style="${TD}">${r.reviewPass}</td></tr>`).join('')
    : ''
  const days = searchDays.map((d) => `<tr><td style="${TD}">${d.day}</td><td style="${TD}">${d.searches}</td><td style="${TD}">${d.founders}</td><td style="${TD}">${d.candidates}</td><td style="${TD}">${d.imported}</td></tr>`).join('')
  const reasons = s.prospecting.topReasons.map(([r, n]) => `${esc(r)} ${n}`).join(DOT)
  const date = now.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' })

  const html = `<div style="font-family:-apple-system,Segoe UI,sans-serif;font-size:14px;color:#222;max-width:720px">
<h2 style="margin-bottom:4px">Cold email scorecard: ${esc(campaign)}</h2>
<div style="color:#666">${date}${DOT}all time for this campaign${DOT}first emails, replies and Notion stages as of this morning</div>
<h3>What it says</h3><ul>${readLines(s, searchDays).map((l) => `<li>${l}</li>`).join('')}</ul>
<h3>Funnel</h3><table style="border-collapse:collapse;font-size:13px">${funnel}</table>
<p style="font-size:13px;color:#444">Replies by meaning: ${meanings}. Opted out: ${f.optedOut}. Bounced: ${f.bounced}.<br>
Meaning comes from your Notion stage when set (Proposal sent, Active, Won = interested; Lost = not interested), otherwise from the automatic read.</p>
<h3>By email in the sequence</h3><table style="border-collapse:collapse;font-size:13px"><tr><th style="${TH}">Email</th><th style="${TH}">Sent</th><th style="${TH}">Replies after it</th></tr>${steps}</table>
${table('By category', s.byCategory)}
${table('By opener (what the first email quoted)', s.byOpener.map((r) => ({ ...r, key: OPENER[r.key] ?? r.key })))}
${table('By search keyword', s.byKeyword)}
<h3>Prospecting</h3>
${runs ? `<table style="border-collapse:collapse;font-size:13px"><tr><th style="${TH}">Run</th><th style="${TH}">Searches</th><th style="${TH}">Added</th><th style="${TH}">Final review passed</th></tr>${runs}</table>` : ''}
${days ? `<table style="border-collapse:collapse;font-size:13px;margin-top:8px"><tr><th style="${TH}">Search day</th><th style="${TH}">Searches</th><th style="${TH}">Founders found</th><th style="${TH}">Passed checks</th><th style="${TH}">Added</th></tr>${days}</table>` : ''}
${reasons ? `<p style="font-size:13px;color:#444">Most common reasons a store was dropped (last 4 runs): ${reasons}</p>` : ''}
<p style="font-size:12px;color:#888">Sent by the outreach engine every Monday. Nothing to do unless a line above is in bold.</p>
</div>`
  const k = s.kill
  const subject = `Cold email scorecard: ${f.emailed} sent, ${f.replied} repl${f.replied === 1 ? 'y' : 'ies'}, ${f.interested} interested${k.met ? ' - KILL RULE MET' : k.evaluated ? '' : ` (${k.remaining} to the ${KILL_AT} read)`}`
  return { subject, html }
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
    const { subject, html } = renderScorecard(campaign, s, searchDays)
    if (preview) return new NextResponse(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Subject': encodeURIComponent(subject) } })

    const apiKey = process.env.RESEND_API_KEY
    if (!apiKey || apiKey.startsWith('re_your')) throw new Error('RESEND_API_KEY not configured')
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Max Wexley <maxwexley@wexadvisory.com>', to: TO, subject, html }),
    })
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`)
    return NextResponse.json({ sent: true, subject, funnel: s.funnel, kill: s.kill })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
