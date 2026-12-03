import { SupabaseClient } from '@supabase/supabase-js'
import { capFor, pauseReason, shouldAdvance, COMPLAINT, STAGES, MIN_SENDS_FOR_A_DAY, type Health } from './send-ramp-rules'

// Ramp state + health for Gmail-API cold sends (email_log.resend_id "gapi:<gmail message id>"). Runs at the start
// of every send-scheduled run in Gmail mode: scans the mailbox for bounces and complaint-like replies, pauses if
// a rule is broken, steps the stage up after a clean stage, and returns how many emails may go out today.
// Throws on any Gmail or Supabase error (the send run then sends nothing). Only problems newer than the last
// resume count, so an old bounce can't re-pause forever.

export const GAPI_PREFIX = 'gapi:'
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me'
const LOCK_STALE_MS = 5 * 60_000
const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

export type Ramp = { stage: number; stage_started_on: string; paused_at: string | null; pause_reason: string | null; resumed_at: string | null }
export type RampStatus = Ramp & { cap: number; sentToday: number; remaining: number; dayInStage: number; sendingDaysInStage: number; advanced: boolean; health: Health; line: string }

async function gmail<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${GMAIL}${path}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
  if (!res.ok) throw new Error(`Gmail API error (${path.slice(0, 80)}): ${res.status} ${(await res.text()).slice(0, 200)}`)
  return res.json() as Promise<T>
}

/** All message ids for a query, following pages (capped). */
async function listIds(token: string, q: string, cap = 300): Promise<string[]> {
  const ids: string[] = []
  let page: string | undefined
  do {
    const r = await gmail<{ messages?: { id: string }[]; nextPageToken?: string }>(token, `/messages?maxResults=100&q=${encodeURIComponent(q)}${page ? `&pageToken=${page}` : ''}`)
    ids.push(...(r.messages ?? []).map((m) => m.id))
    page = r.nextPageToken
  } while (page && ids.length < cap)
  return ids
}

type Meta = { id: string; internalDate: string; snippet?: string; payload?: { headers?: { name: string; value: string }[] } }
/** Metadata for many messages, 10 at a time. */
async function metas(token: string, ids: string[], headers: string[]): Promise<Meta[]> {
  const qs = headers.map((h) => `&metadataHeaders=${h}`).join('')
  const out: Meta[] = []
  for (let i = 0; i < ids.length; i += 10) out.push(...await Promise.all(ids.slice(i, i + 10).map((id) => gmail<Meta>(token, `/messages/${id}?format=metadata${qs}`))))
  return out
}
const header = (m: Meta, name: string) => m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? ''
const ADDR = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g

export async function loadRamp(sb: SupabaseClient): Promise<Ramp> {
  const { data, error } = await sb.from('send_ramp').select('stage,stage_started_on,paused_at,pause_reason,resumed_at').eq('id', 1).single()
  if (error) throw new Error(`send_ramp read failed: ${error.message}`)
  return data as Ramp
}

async function saveRamp(sb: SupabaseClient, patch: Record<string, unknown>) {
  const { error } = await sb.from('send_ramp').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', 1)
  if (error) throw new Error(`send_ramp update failed: ${error.message}`)
}

export async function pauseRamp(sb: SupabaseClient, reason: string) {
  await saveRamp(sb, { paused_at: new Date().toISOString(), pause_reason: reason })
}

/** Atomic run lock: true if this run may send. A lock older than 5 minutes is treated as stale. */
export async function takeLock(sb: SupabaseClient): Promise<boolean> {
  const stale = new Date(Date.now() - LOCK_STALE_MS).toISOString()
  const { data, error } = await sb.from('send_ramp').update({ run_lock_at: new Date().toISOString() }).eq('id', 1)
    .or(`run_lock_at.is.null,run_lock_at.lt.${stale}`).select('id')
  if (error) throw new Error(`send lock failed: ${error.message}`)
  return (data ?? []).length === 1
}
export async function releaseLock(sb: SupabaseClient) {
  const { error } = await sb.from('send_ramp').update({ run_lock_at: null }).eq('id', 1)
  if (error) throw new Error(`send unlock failed: ${error.message}`)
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
 * Bounces: only Gmail's delivery-failure notices that name the address in X-Failed-Recipients (permanent
 * failures; delay notices carry no such header). Never overwrites a replied/unsubscribed prospect.
 * Complaints: replies from anyone we emailed through Gmail in the last 14 days, read in chunks of 25 senders.
 * Both only count when newer than `since` (the last resume).
 */
async function scanMailbox(sb: SupabaseClient, token: string, sends: SendRow[], since: number): Promise<{ complaints: string[] }> {
  const ids = [...new Set(sends.map((s) => s.prospect_id))]
  if (!ids.length) return { complaints: [] }
  type P = { id: string; email: string; status: string; bounced_at: string | null }
  const { data: ps, error } = await sb.from('prospects').select('id,email,status,bounced_at').in('id', ids)
  if (error) throw new Error(`prospects read failed: ${error.message}`)
  const byEmail = new Map(((ps ?? []) as P[]).map((p) => [p.email.trim().toLowerCase(), p]))

  const bounceIds = await listIds(token, 'from:mailer-daemon newer_than:4d -subject:delay -subject:delayed', 100)
  for (const m of await metas(token, bounceIds, ['X-Failed-Recipients'])) {
    if (Number(m.internalDate) <= since) continue
    for (const a of header(m, 'X-Failed-Recipients').toLowerCase().match(ADDR) ?? []) {
      const p = byEmail.get(a)
      if (!p || p.bounced_at || ['replied', 'unsubscribed'].includes(p.status)) continue
      const at = new Date(Number(m.internalDate)).toISOString()
      const { error: uErr } = await sb.from('prospects').update({ status: 'bounced', bounced_at: at }).eq('id', p.id).not('status', 'in', '(replied,unsubscribed)')
      if (uErr) throw new Error(`bounce update failed for ${a}: ${uErr.message}`)
      p.bounced_at = at
    }
  }

  const complaints: string[] = []
  const recentIds = new Set(sends.filter((s) => Date.now() - new Date(s.sent_at).getTime() < 14 * 86_400_000).map((s) => s.prospect_id))
  const addrs = ((ps ?? []) as P[]).filter((p) => recentIds.has(p.id)).map((p) => p.email.trim().toLowerCase())
  for (let i = 0; i < addrs.length; i += 25) {
    const chunk = addrs.slice(i, i + 25)
    const replyIds = await listIds(token, `newer_than:4d -in:sent from:(${chunk.join(' OR ')})`, 100)
    for (const m of await metas(token, replyIds, ['From', 'Subject'])) {
      if (Number(m.internalDate) <= since) continue
      const addr = header(m, 'From').toLowerCase().match(ADDR)?.[0]
      if (!addr || !chunk.includes(addr)) continue
      if (COMPLAINT.test(`${header(m, 'Subject')} ${m.snippet ?? ''}`)) complaints.push(`${addr} ("${(m.snippet ?? '').slice(0, 80)}")`)
    }
  }
  return { complaints }
}

export async function evaluateRamp(sb: SupabaseClient, token: string, now = new Date()): Promise<RampStatus> {
  let ramp = await loadRamp(sb)
  const today = nyDay(now)
  const since = ramp.resumed_at ? new Date(ramp.resumed_at).getTime() : 0
  const allSends = await recentSends(sb)
  const { complaints } = await scanMailbox(sb, token, allSends, since)
  const sends = allSends.filter((s) => new Date(s.sent_at).getTime() > since) // bounce rules only look past the resume

  const ids = [...new Set(sends.map((s) => s.prospect_id))]
  const bounced = new Map<string, string>()
  if (ids.length) {
    const { data, error } = await sb.from('prospects').select('id,bounced_at').in('id', ids).not('bounced_at', 'is', null)
    if (error) throw new Error(`bounce read failed: ${error.message}`)
    for (const r of data ?? []) if (new Date(r.bounced_at).getTime() > since) bounced.set(r.id, r.bounced_at)
  }
  const last30 = sends.slice(0, 30)
  const health: Health = {
    bouncesToday: [...bounced.values()].filter((b) => nyDay(new Date(b)) === today).length,
    bouncesLast30: new Set(last30.filter((s) => bounced.has(s.prospect_id)).map((s) => s.prospect_id)).size,
    complaints,
  }

  const inStage = allSends.filter((s) => nyDay(new Date(s.sent_at)) >= ramp.stage_started_on)
  const perDay = new Map<string, number>()
  for (const s of inStage) { const d = nyDay(new Date(s.sent_at)); if (d < today) perDay.set(d, (perDay.get(d) ?? 0) + 1) }
  const countedDays = [...perDay.values()].filter((n) => n >= MIN_SENDS_FOR_A_DAY).length
  const sentToday = allSends.filter((s) => nyDay(new Date(s.sent_at)) === today).length
  let advanced = false

  if (!ramp.paused_at) {
    const reason = pauseReason(health)
    if (reason) {
      await pauseRamp(sb, reason)
      ramp = { ...ramp, paused_at: now.toISOString(), pause_reason: reason }
    } else {
      const stageBounces = new Set(inStage.filter((s) => bounced.has(s.prospect_id)).map((s) => s.prospect_id)).size
      if (sentToday === 0 && shouldAdvance(ramp.stage, countedDays, stageBounces, complaints.length)) {
        ramp = { ...ramp, stage: ramp.stage + 1, stage_started_on: today }
        await saveRamp(sb, { stage: ramp.stage, stage_started_on: today })
        advanced = true
      }
    }
  }

  const sendingDaysInStage = advanced ? 0 : countedDays
  const dayInStage = sendingDaysInStage + 1
  const cap = ramp.paused_at ? 0 : capFor(ramp.stage, dayInStage)
  const remaining = Math.max(0, cap - sentToday)
  const s = STAGES[ramp.stage - 1]
  const line = ramp.paused_at
    ? `Gmail sending PAUSED since ${ramp.paused_at.slice(0, 10)}: ${ramp.pause_reason}. Resume (after the cause is fixed): POST /api/send-ramp?resume=1`
    : `Gmail sending: stage ${ramp.stage} of 4 (${s.lo}-${s.hi}/day), sending day ${dayInStage} of 5, cap today ${cap}, sent today ${sentToday}${advanced ? ' (stepped up today)' : ''}. Bounces: ${health.bouncesToday} today, ${health.bouncesLast30} in the last 30. Complaints: ${complaints.length}.`
  return { ...ramp, cap, sentToday, remaining, dayInStage, sendingDaysInStage, advanced, health, line }
}
