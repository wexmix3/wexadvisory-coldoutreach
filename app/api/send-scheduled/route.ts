import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { renderTemplate } from '@/lib/tokens'
import { Prospect } from '@/lib/types'
import { blockReason, loadSuppressedDomains } from '@/lib/suppression'
import { getGmailAccessToken } from '@/lib/dmarc/gmail-auth'
import { sendPlain, messageIdHeader, GmailSendError } from '@/lib/gmail-send'
import { evaluateRamp, pauseRamp, takeLock, releaseLock, GAPI_PREFIX } from '@/lib/send-ramp'
import { contentProblems } from '@/lib/send-ramp-rules'
import { initialReady, orderInitial, sendingAllowed, templateFits, ROUTED_CAMPAIGNS } from '@/lib/campaign-routing'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  return req.headers.get('authorization') === `Bearer ${secret}`
}

const MAX_INITIAL_PER_BATCH = Number(process.env.MAX_INITIAL_PER_BATCH ?? 10)
const MIN_FIT_SCORE = Number(process.env.MIN_FIT_SCORE ?? 50)
const MAX_FOLLOWUP_PER_BATCH = Number(process.env.MAX_FOLLOWUP_PER_BATCH ?? 10)
const FROM_NAME = 'Max Wexley'
const FROM_EMAIL = 'max@send.wexadvisory.com'
const REPLY_TO = 'maxwexley@wexadvisory.com'
const FOLLOWUP1_DAYS = 5
const FOLLOWUP2_DAYS = 7
// A follow-up only goes out while the previous email is recent. Oldest-first with no window sent
// every slot from 2026-10-14 to prospects first emailed 2026-05-31 (409 May-August rows ahead of
// any October contact), so new named contacts never got a follow-up.
const FOLLOWUP_WINDOW_DAYS = Number(process.env.FOLLOWUP_WINDOW_DAYS ?? 30)
// A prospect whose send fails this many times in a row (in runs where other sends worked) is retired. %20info@njcrash.com failed every run
// from 2026-10-06 and held the first follow-up slot each day.
const MAX_SEND_FAILURES = 3

function daysAgo(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return d.toISOString()
}

type QueueItem = { prospect: Prospect; send_type: 'initial' | 'followup1' | 'followup2' }

// First emails only go to a prospect we can greet by name. Through September 2026, 83% of
// new prospects were nameless scraped inboxes ("Hi there" to info@/office@), and every reply
// was a front-desk decline. Follow-ups are not gated, so sequences already in flight finish.
// Set REQUIRE_CONTACT_NAME=false to switch the hold off.
const REQUIRE_CONTACT_NAME = process.env.REQUIRE_CONTACT_NAME !== 'false'

// Gmail mode (SEND_VIA=gmail) passes the ramp's caps, and only follows up sequences that started in Gmail, so a
// follow-up always replies inside its own thread.
type QueueOpts = { onlyFollowupIds?: Set<string>; totalCap?: number }

async function buildQueue(opts: QueueOpts = {}): Promise<{ queue: QueueItem[]; heldNoContactName: number }> {
  const sb = getSupabaseAdmin()
  const sendable = () => sb.from('prospects').select('*').eq('status', 'queued').not('fit_score', 'is', null).gte('fit_score', MIN_FIT_SCORE)
  // neq alone also drops NULLs: in SQL, NULL <> '' is not true.
  const named = () => sendable().neq('contact_name', '')
  const { data: generalInitial, error: iErr } = await (REQUIRE_CONTACT_NAME ? named() : sendable()).order('fit_score', { ascending: false, nullsFirst: false }).limit(500)
  if (iErr) throw new Error(`Initial queue query failed: ${iErr.message}`)
  // Routed-campaign prospects get their own query, so 500 higher-scored generic rows can never crowd them out.
  const { data: campaignInitial, error: rErr } = await (REQUIRE_CONTACT_NAME ? named() : sendable()).in('campaign', [...ROUTED_CAMPAIGNS]).order('fit_score', { ascending: false, nullsFirst: false }).limit(200)
  if (rErr) throw new Error(`Campaign queue query failed: ${rErr.message}`)
  const seen = new Set((campaignInitial ?? []).map((p) => p.id))
  const initial = [...(campaignInitial ?? []), ...(generalInitial ?? []).filter((p) => !seen.has(p.id))]
  const { count: nameless, error: cErr } = await sb.from('prospects').select('id', { count: 'exact', head: true }).eq('status', 'queued').not('fit_score', 'is', null).gte('fit_score', MIN_FIT_SCORE).or('contact_name.is.null,contact_name.eq.')
  if (cErr) throw new Error(`Held-prospect count failed: ${cErr.message}`)
  const heldNoContactName = REQUIRE_CONTACT_NAME ? (nameless ?? 0) : 0

  const [{ data: f1, error: f1Err }, { data: f2, error: f2Err }] = await Promise.all([
    // Newest first: the follow-up lands on schedule for the most recent (named) contacts, and
    // anything the cap can't reach ages out of the window instead of blocking the queue
    sb.from('prospects').select('*').eq('status', 'initial_sent').lte('initial_sent_at', daysAgo(FOLLOWUP1_DAYS)).gte('initial_sent_at', daysAgo(FOLLOWUP_WINDOW_DAYS)).order('initial_sent_at', { ascending: false }).limit(500),
    sb.from('prospects').select('*').eq('status', 'followup1_sent').lte('followup1_sent_at', daysAgo(FOLLOWUP2_DAYS)).gte('followup1_sent_at', daysAgo(FOLLOWUP_WINDOW_DAYS)).order('followup1_sent_at', { ascending: false }).limit(500),
  ])
  if (f1Err) throw new Error(`Follow-up 1 queue query failed: ${f1Err.message}`)
  if (f2Err) throw new Error(`Follow-up 2 queue query failed: ${f2Err.message}`)

  // f2 before f1, both sorted newest-first within their group
  const followups: QueueItem[] = [
    ...(f2 ?? []).map(p => ({ prospect: p, send_type: 'followup2' as const })),
    ...(f1 ?? []).map(p => ({ prospect: p, send_type: 'followup1' as const })),
  ]

  // Filtered before the caps so a blocked prospect never takes a slot.
  const suppressed = await loadSuppressedDomains(sb)
  const allowed = (p: Prospect) => {
    const why = blockReason(p, suppressed)
    if (why) console.warn(`[send-scheduled] skipped ${p.email}: ${why}`)
    return !why
  }
  const followupBatch = followups
    .filter(f => !opts.onlyFollowupIds || opts.onlyFollowupIds.has(f.prospect.id))
    .filter(f => sendingAllowed(f.prospect))
    .filter(f => allowed(f.prospect))
    .slice(0, opts.totalCap ?? MAX_FOLLOWUP_PER_BATCH)
  const initialCap = opts.totalCap !== undefined ? Math.max(0, opts.totalCap - followupBatch.length) : MAX_INITIAL_PER_BATCH
  // Campaign prospects need a fresh finding to quote, and go first (lib/campaign-routing.ts).
  const initialBatch: QueueItem[] = orderInitial((initial ?? []).filter((p) => sendingAllowed(p) && initialReady(p)))
    .filter(allowed).slice(0, initialCap).map(p => ({ prospect: p, send_type: 'initial' as const }))

  // Not an error, but it must not look like a broken cron: the hold is working as designed
  // and the supply of named prospects has run out.
  if (initialBatch.length === 0 && heldNoContactName > 0) {
    console.warn(`[send-scheduled] 0 first emails: ${heldNoContactName} eligible prospect(s) held for having no contact name (REQUIRE_CONTACT_NAME)`)
  }

  return { queue: [...followupBatch, ...initialBatch], heldNoContactName }
}

async function sendEmail(to: string, subject: string, body: string, unsubUrl: string, plainText: boolean): Promise<string | null> {
  const apiKey = process.env.BREVO_API_KEY
  if (!apiKey) throw new Error('BREVO_API_KEY not configured')
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sender: { name: FROM_NAME, email: FROM_EMAIL },
      to: [{ email: to }],
      replyTo: { email: REPLY_TO },
      subject,
      // Plain-text templates carry no links and no tracking pixel: nothing for link
      // scanners to click, and the reply is the only conversion signal.
      ...(plainText ? { textContent: body } : { htmlContent: body }),
      headers: {
        'List-Unsubscribe': `<${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    }),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.message ?? 'Brevo error')
  return data.messageId ?? null
}

const RESUME_DATE = new Date('2026-07-22T00:00:00Z')

const STATUS_MAP: Record<string, { status: string; field: string }> = {
  initial: { status: 'initial_sent', field: 'initial_sent_at' },
  followup1: { status: 'followup1_sent', field: 'followup1_sent_at' },
  followup2: { status: 'followup2_sent', field: 'followup2_sent_at' },
}

// Gmail mode: real plain text from max@wexadvisory.com, capped by the ramp (lib/send-ramp.ts), every email
// content-checked before it goes out, follow-ups replying inside the first email's thread. A Gmail limit or
// throttle pauses the ramp and stops the run.
const RUN_BUDGET_MS = 40_000 // stop starting new sends well inside maxDuration (60 s)

async function sendViaGmail() {
  const sb = getSupabaseAdmin()
  if (!(await takeLock(sb))) return { mode: 'gmail', sent: 0, locked: true, message: 'another send run is in progress' }
  try {
    return await sendViaGmailLocked(sb)
  } finally {
    // Never let a failed unlock hide the run's real result; the lock goes stale after 5 minutes anyway.
    try { await releaseLock(sb) } catch (err) { console.error('[send-scheduled] unlock failed', err) }
  }
}

async function sendViaGmailLocked(sb: ReturnType<typeof getSupabaseAdmin>) {
  const t0 = Date.now()
  const token = await getGmailAccessToken()
  const ramp = await evaluateRamp(sb, token)
  const results = { mode: 'gmail', sent: 0, failed: 0, skipped: 0, heldNoContactName: 0, errors: [] as string[], ramp: ramp.line }
  if (ramp.paused_at || ramp.remaining === 0) return results

  const { data: firsts, error: fErr } = await sb.from('email_log').select('prospect_id,resend_id,gmail_thread_id,subject')
    .eq('template_type', 'initial').eq('status', 'sent').like('resend_id', `${GAPI_PREFIX}%`)
  if (fErr) throw new Error(`initial Gmail sends read failed: ${fErr.message}`)
  const firstBy = new Map((firsts ?? []).map((r: { prospect_id: string; resend_id: string; gmail_thread_id: string | null; subject: string }) => [r.prospect_id, r]))

  const { queue: rawQueue, heldNoContactName } = await buildQueue({ onlyFollowupIds: new Set(firstBy.keys()), totalCap: ramp.remaining })
  // Never a second first email to someone who already got one through Gmail.
  const queue = rawQueue.filter((q) => q.send_type !== 'initial' || !firstBy.has(q.prospect.id))
  results.heldNoContactName = heldNoContactName
  const { data: templates, error: tErr } = await sb.from('templates').select('*').eq('active', true).eq('is_plain_text', true)
  if (tErr) throw new Error(`templates read failed: ${tErr.message}`)
  const byType: Record<string, NonNullable<typeof templates>> = {}
  for (const t of templates ?? []) (byType[t.type] ??= []).push(t)

  let limitPause: string | null = null
  for (const { prospect, send_type } of queue) {
    if (Date.now() - t0 > RUN_BUDGET_MS) { results.errors.push(`stopped early: ${Math.round((Date.now() - t0) / 1000)} s used, the rest wait for the next run`); break }
    const variants = (byType[send_type] ?? []).filter((t) => templateFits(t, prospect))
    if (!variants.length) { results.skipped++; results.errors.push(`${prospect.email}: no active plain-text ${send_type} template${prospect.campaign ? ` for campaign ${prospect.campaign}` : ''}`); continue }
    const template = variants[Math.floor(Math.random() * variants.length)]
    const body = renderTemplate(template.body_html, prospect, '')
    let subject = renderTemplate(template.subject, prospect, '')
    const first = send_type === 'initial' ? null : firstBy.get(prospect.id)
    if (send_type !== 'initial') {
      if (!first?.gmail_thread_id) { results.skipped++; results.errors.push(`${prospect.email}: no Gmail thread to follow up in`); continue }
      subject = /^re:/i.test(first.subject) ? first.subject : `Re: ${first.subject}`
    }
    const problems = contentProblems(subject, body)
    if (problems.length) { results.skipped++; results.errors.push(`${prospect.email}: not sent, content check failed (${problems.join(', ')}) in ${send_type} v${template.variant}`); continue }

    // Claim first: move the prospect to its sent status only if it is still where the queue found it. A second run,
    // or a crash after the send, can then never send this email again (worst case: one email marked sent but missed).
    const { status, field } = STATUS_MAP[send_type]
    const prev = prospect.status
    const { data: claimed, error: cErr } = await sb.from('prospects').update({ status, [field]: new Date().toISOString() }).eq('id', prospect.id).eq('status', prev).select('id')
    if (cErr) throw new Error(`claim failed for ${prospect.email}: ${cErr.message}`)
    if (!claimed?.length) { results.skipped++; continue }
    const unclaim = async (to: string) => {
      const { error } = await sb.from('prospects').update({ status: to, [field]: null }).eq('id', prospect.id).eq('status', status)
      if (error) results.errors.push(`${prospect.email}: could not reset status: ${error.message}`)
    }

    let inReplyTo: string | null = null
    if (first) {
      try {
        inReplyTo = await messageIdHeader(token, first.resend_id.slice(GAPI_PREFIX.length))
      } catch (err) {
        await unclaim(prev) // nothing was sent, so reverting is safe
        results.skipped++
        results.errors.push(`${prospect.email}: could not read the first email (${err instanceof Error ? err.message.slice(0, 120) : 'Unknown'}), follow-up not sent`)
        continue
      }
      if (!inReplyTo) { await unclaim(prev); results.skipped++; results.errors.push(`${prospect.email}: first email's Message-ID not found, follow-up not sent`); continue }
    }

    let sent: { id: string; threadId: string }
    try {
      sent = await sendPlain(token, { to: prospect.email, subject, body, threadId: first?.gmail_thread_id ?? null, inReplyTo })
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown'
      if (!(err instanceof GmailSendError) && !/not a single plain email address|header injection/.test(msg)) {
        // Timeout or network error: Gmail may have accepted the email. Keep the claim (never risk a duplicate) and pause.
        limitPause = `send to ${prospect.email} ended without a clear answer from Gmail (${msg.slice(0, 120)}); check Sent before resuming`
        break
      }
      if (err instanceof GmailSendError && (err.limitHit || err.status === 401 || err.status === 403)) {
        // Throttled, signed out or not allowed: an account problem, not this prospect's. Revert and pause.
        await unclaim(prev)
        limitPause = `Gmail refused a send (${err.status}): ${msg.slice(0, 160)}`
        break
      }
      // Gmail rejected this message outright (400/404/422) or the address is invalid: retire, don't retry daily.
      const permanent = !(err instanceof GmailSendError) || [400, 404, 422].includes(err.status)
      await unclaim(permanent ? 'exhausted' : prev)
      results.failed++
      results.errors.push(`${prospect.email}: ${permanent ? 'retired, ' : ''}${msg}`)
      await sb.from('email_log').insert({ prospect_id: prospect.id, template_type: send_type, variant: template.variant, subject, body_html: '', status: 'failed' })
      continue
    }

    // Record the send (retry once). If it can't be recorded, today's count would be wrong: pause rather than guess.
    // finding_kind = the opener this first email used (the prospect's finding is re-checked later; the scorecard needs this one).
    const row = { prospect_id: prospect.id, template_type: send_type, variant: template.variant, subject, body_html: body, resend_id: `${GAPI_PREFIX}${sent.id}`, gmail_thread_id: sent.threadId, status: 'sent', finding_kind: send_type === 'initial' ? prospect.finding_kind ?? null : null }
    let { error: lErr } = await sb.from('email_log').insert(row)
    if (lErr) ({ error: lErr } = await sb.from('email_log').insert(row))
    results.sent++
    if (lErr) { limitPause = `a send to ${prospect.email} went out but could not be logged (${lErr.message})`; break }

    await new Promise(r => setTimeout(r, 1000 + Math.floor(Math.random() * 1000))) // human pace
  }
  if (limitPause) {
    results.errors.push(`PAUSED: ${limitPause}`)
    try { await pauseRamp(sb, limitPause) } catch { await pauseRamp(sb, limitPause) } // second try; a throw here fails the run loudly
  }
  return results
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  if (new Date() < RESUME_DATE) {
    return NextResponse.json({ sent: 0, skipped: true, message: 'Paused until 2026-07-22 for Gmail spam-reputation reset -- see state/worksheets/outreach-tool-deliverability-2026-07-15.md' })
  }

  if (process.env.SEND_VIA === 'gmail') {
    try {
      return NextResponse.json(await sendViaGmail())
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown', sent: 0 }, { status: 500 })
    }
  }

  const sb = getSupabaseAdmin()
  const { queue, heldNoContactName } = await buildQueue()
  if (queue.length === 0) {
    return NextResponse.json({ sent: 0, failed: 0, heldNoContactName, message: 'Nothing to send' })
  }

  const { data: templates, error: tErr } = await sb.from('templates').select('*').eq('active', true)
  if (tErr) return NextResponse.json({ error: tErr.message }, { status: 500 })

  const templatesByType: Record<string, typeof templates> = {}
  for (const t of templates) {
    (templatesByType[t.type] ??= []).push(t)
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin
  const results = { sent: 0, failed: 0, heldNoContactName, errors: [] as string[] }
  const failedThisRun: Prospect[] = []

  for (const { prospect, send_type } of queue) {
    const variants = (templatesByType[send_type] ?? []).filter((t) => templateFits(t, prospect))
    if (variants.length === 0) { results.failed++; continue }
    const template = variants[Math.floor(Math.random() * variants.length)]

    const unsubUrl = `${appUrl}/api/unsubscribe?id=${prospect.id}`
    const subject = renderTemplate(template.subject, prospect, unsubUrl)
    const html = renderTemplate(template.body_html, prospect, unsubUrl)

    try {
      const messageId = await sendEmail(prospect.email, subject, html, unsubUrl, Boolean(template.is_plain_text))
      const now = new Date().toISOString()
      const statusMap: Record<string, { status: string; field: string }> = {
        initial: { status: 'initial_sent', field: 'initial_sent_at' },
        followup1: { status: 'followup1_sent', field: 'followup1_sent_at' },
        followup2: { status: 'followup2_sent', field: 'followup2_sent_at' },
      }
      const { status, field } = statusMap[send_type]
      await Promise.all([
        sb.from('email_log').insert({ prospect_id: prospect.id, template_type: send_type, variant: template.variant, subject, body_html: html, resend_id: messageId, status: 'sent' }),
        sb.from('prospects').update({ status, [field]: now }).eq('id', prospect.id),
      ])
      results.sent++
    } catch (err) {
      results.failed++
      results.errors.push(`${prospect.email}: ${err instanceof Error ? err.message : 'Unknown'}`)
      await sb.from('email_log').insert({ prospect_id: prospect.id, template_type: send_type, variant: template.variant, subject: renderTemplate(template.subject, prospect, ''), body_html: '', status: 'failed' })
      failedThisRun.push(prospect)
    }

    await new Promise(r => setTimeout(r, 200))
  }

  // Retire only when other sends in this run went through: if every send failed, the problem is
  // Brevo or the key, not the address, and retiring would drop good prospects.
  if (results.sent > 0) {
    for (const prospect of failedThisRun) {
      const { data: lastSent, error: lErr } = await sb.from('email_log').select('sent_at').eq('prospect_id', prospect.id).eq('status', 'sent').order('sent_at', { ascending: false }).limit(1)
      if (lErr) { results.errors.push(`${prospect.email}: last-send query failed: ${lErr.message}`); continue }
      // Failures since the last successful send only, so old one-off failures don't count
      let q = sb.from('email_log').select('id', { count: 'exact', head: true }).eq('prospect_id', prospect.id).eq('status', 'failed')
      if (lastSent?.[0]?.sent_at) q = q.gt('sent_at', lastSent[0].sent_at)
      const { count: failures, error: fErr } = await q
      if (fErr) { results.errors.push(`${prospect.email}: failure count query failed: ${fErr.message}`); continue }
      if ((failures ?? 0) >= MAX_SEND_FAILURES) {
        const { error: xErr } = await sb.from('prospects').update({ status: 'exhausted' }).eq('id', prospect.id)
        results.errors.push(xErr ? `${prospect.email}: retire failed: ${xErr.message}` : `${prospect.email}: retired after ${failures} failed sends in a row`)
      }
    }
  }

  return NextResponse.json(results)
}
