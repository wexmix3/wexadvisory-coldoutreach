import { SupabaseClient } from '@supabase/supabase-js'
import { capFor, pauseReason, shouldAdvance, COMPLAINT, STAGES, type Health } from './send-ramp-rules'

// Ramp state + health for Gmail-API cold sends (email_log.resend_id "gapi:<gmail message id>"). Runs at the start
// of every send-scheduled run in Gmail mode: scans the mailbox for bounces and complaint-like replies, pauses if
// a rule is broken, steps the stage up after a clean stage, and returns how many emails may go out today.
// Throws on any Gmail or Supabase error (the send run then sends nothing).

export const GAPI_PREFIX = 'gapi:'
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me'
const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

export type Ramp = { stage: number; stage_started_on: string; paused_at: string | null; pause_reason: string | null }
export type RampStatus = Ramp & { cap: number; sentToday: number; remaining: number; dayInStage: number; sendingDaysInStage: number; advanced: boolean; health: Health; line: string }

async function gmail<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${GMAIL}${path}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
  if (!res.ok) throw new Error(`Gmail API error (${path}): ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.json() as Promise<T>
}

export async function loadRamp(sb: SupabaseClient): Promise<Ramp> {
  const { data, error } = await sb.from('send_ramp').select('stage,stage_started_on,paused_at,pause_reason').eq('id', 1).single()
  if (error) throw new Error(`send_ramp read failed: ${error.message}`)
  return data as Ramp
}

async function saveRamp(sb: SupabaseClient, patch: Partial<Ramp>) {
  const { error } = await sb.from('send_ramp').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', 1)
  if (error) throw new Error(`send_ramp update failed: ${error.message}`)
}

export async function pauseRamp(sb: SupabaseClient, reason: string) {
  await saveRamp(sb, { paused_at: new Date().toISOString(), pause_reason: reason })
}

type SendRow = { prospect_id: string; sent_at: string }

/** Gmail-API sends in the last 45 days, newest first. */
async function recentSends(sb: SupabaseClient): Promise<SendRow[]> {
  const since = new Date(Date.now() - 45 * 86_400_000).toISOString()
  const { data, error } = await sb.from('email_log').select('prospect_id,sent_at').like('resend_id', `${GAPI_PREFIX}%`).eq('status', 'sent').gte('sent_at', since).order('sent_at', { ascending: false })
  if (error) throw new Error(`email_log read failed: ${error.message}`)
  return (data ?? []) as SendRow[]
}

/**
 * Bounces: Gmail's own delivery-failure messages (X-Failed-Recipients) for addresses we emailed through Gmail.
 * Marks the prospect bounced. Complaints: replies from those prospects whose text reads like a spam complaint.
 */
async function scanMailbox(sb: SupabaseClient, token: string, sends: SendRow[]): Promise<{ complaints: string[] }> {
  const ids = [...new Set(sends.map((s) => s.prospect_id))]
  if (!ids.length) return { complaints: [] }
  const { data: ps, error } = await sb.from('prospects').select('id,email,status,bounced_at').in('id', ids)
  if (error) throw new Error(`prospects read failed: ${error.message}`)
  const byEmail = new Map((ps ?? []).map((p: { id: string; email: string; status: string; bounced_at: string | null }) => [p.email.toLowerCase(), p]))

  const bq = encodeURIComponent('from:(mailer-daemon OR postmaster) newer_than:4d -subject:delay -subject:delayed')
  const bl = await gmail<{ messages?: { id: string }[] }>(token, `/messages?maxResults=50&q=${bq}`)
  for (const m of bl.messages ?? []) {
    const msg = await gmail<{ snippet?: string; payload?: { headers?: { name: string; value: string }[] } }>(token, `/messages/${m.id}?format=metadata&metadataHeaders=X-Failed-Recipients`)
    const failed = msg.payload?.headers?.find((h) => h.name.toLowerCase() === 'x-failed-recipients')?.value ?? ''
    const addrs = (failed || msg.snippet || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) ?? []
    for (const a of addrs) {
      const p = byEmail.get(a)
      if (!p || p.bounced_at) continue
      const now = new Date().toISOString()
      const { error: uErr } = await sb.from('prospects').update({ status: 'bounced', bounced_at: now }).eq('id', p.id)
      if (uErr) throw new Error(`bounce update failed for ${a}: ${uErr.message}`)
      p.bounced_at = now
    }
  }

  const complaints: string[] = []
  // Only mail from people we emailed through Gmail in the last ~2 weeks (keeps the scan to a few calls).
  const recentIds = new Set(sends.filter((s) => Date.now() - new Date(s.sent_at).getTime() < 14 * 86_400_000).map((s) => s.prospect_id))
  const recentAddrs = (ps ?? []).filter((p: { id: string }) => recentIds.has(p.id)).map((p: { email: string }) => p.email.toLowerCase()).slice(0, 60)
  if (!recentAddrs.length) return { complaints }
  const rq = encodeURIComponent(`newer_than:4d -in:sent from:(${recentAddrs.join(' OR ')})`)
  const rl = await gmail<{ messages?: { id: string }[] }>(token, `/messages?maxResults=50&q=${rq}`)
  for (const m of rl.messages ?? []) {
    const msg = await gmail<{ snippet?: string; payload?: { headers?: { name: string; value: string }[] } }>(token, `/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`)
    const from = (msg.payload?.headers?.find((h) => h.name === 'From')?.value ?? '').toLowerCase()
    const addr = from.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/)?.[0]
    if (!addr || !byEmail.has(addr)) continue
    const subject = msg.payload?.headers?.find((h) => h.name === 'Subject')?.value ?? ''
    if (COMPLAINT.test(`${subject} ${msg.snippet ?? ''}`)) complaints.push(`${addr} ("${(msg.snippet ?? '').slice(0, 80)}")`)
  }
  return { complaints }
}

export async function evaluateRamp(sb: SupabaseClient, token: string, now = new Date()): Promise<RampStatus> {
  let ramp = await loadRamp(sb)
  const today = nyDay(now)
  const sends = await recentSends(sb)
  const { complaints } = await scanMailbox(sb, token, sends)

  const ids = [...new Set(sends.map((s) => s.prospect_id))]
  const bounced = new Map<string, string>()
  if (ids.length) {
    const { data, error } = await sb.from('prospects').select('id,bounced_at').in('id', ids).not('bounced_at', 'is', null)
    if (error) throw new Error(`bounce read failed: ${error.message}`)
    for (const r of data ?? []) bounced.set(r.id, r.bounced_at)
  }
  const last30 = sends.slice(0, 30)
  const health: Health = {
    bouncesToday: [...bounced.values()].filter((b) => nyDay(new Date(b)) === today).length,
    bouncesLast30: new Set(last30.filter((s) => bounced.has(s.prospect_id)).map((s) => s.prospect_id)).size,
    complaints,
  }

  const inStage = sends.filter((s) => nyDay(new Date(s.sent_at)) >= ramp.stage_started_on)
  const daysBeforeToday = new Set(inStage.map((s) => nyDay(new Date(s.sent_at))).filter((d) => d < today))
  const sentToday = sends.filter((s) => nyDay(new Date(s.sent_at)) === today).length
  let advanced = false

  if (!ramp.paused_at) {
    const reason = pauseReason(health)
    if (reason) {
      await pauseRamp(sb, reason)
      ramp = { ...ramp, paused_at: now.toISOString(), pause_reason: reason }
    } else {
      const stageBounces = new Set(inStage.filter((s) => bounced.has(s.prospect_id)).map((s) => s.prospect_id)).size
      if (sentToday === 0 && shouldAdvance(ramp.stage, daysBeforeToday.size, stageBounces, complaints.length)) {
        ramp = { ...ramp, stage: ramp.stage + 1, stage_started_on: today }
        await saveRamp(sb, { stage: ramp.stage, stage_started_on: today })
        advanced = true
      }
    }
  }

  const sendingDaysInStage = advanced ? 0 : daysBeforeToday.size
  const dayInStage = sendingDaysInStage + 1
  const cap = ramp.paused_at ? 0 : capFor(ramp.stage, dayInStage)
  const remaining = Math.max(0, cap - sentToday)
  const s = STAGES[ramp.stage - 1]
  const line = ramp.paused_at
    ? `Gmail sending PAUSED since ${ramp.paused_at.slice(0, 10)}: ${ramp.pause_reason}. Resume: /api/send-ramp?resume=1 after the cause is fixed.`
    : `Gmail sending: stage ${ramp.stage} of 4 (${s.lo}-${s.hi}/day), sending day ${dayInStage} of 5, cap today ${cap}, sent today ${sentToday}${advanced ? ' (stepped up today)' : ''}. Bounces: ${health.bouncesToday} today, ${health.bouncesLast30} in the last 30. Complaints: ${complaints.length}.`
  return { ...ramp, cap, sentToday, remaining, dayInStage, sendingDaysInStage, advanced, health, line }
}
