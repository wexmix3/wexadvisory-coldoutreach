// Pure rules for the Notion CRM sync (lib/notion-crm-sync.ts does the I/O). No imports, so it can be tested
// with plain `node` (type stripping): see scripts/crm-plan.test.mjs.
//
// Who gets a row: every hand-sent Gmail pitch (notes start "[manual-gmail") and every prospect who replied.
// The ~900 automated sends with no reply stay in the engine and are only counted in the Campaigns table.
//
// Ownership: the engine writes Stage, Next action and Next date only while the Notion stage is blank, New or
// Contacted. From "In conversation" on, those belong to Max; the engine then only moves Last touch forward.
// The one exception: a reply newer than the row's Last touch moves a Lost/Paused row back to In conversation.

export const AUTOMATED = 'Cold email (automated)'
export const MANUAL_TAG = '[manual-gmail'
export const HAND_FOLLOWUP_DAYS = [3, 5] // same as lib/manual-sync.ts FOLLOWUP_DAYS
const DAY = 86_400_000

export type CrmProspect = {
  id: string
  business_name: string
  contact_name: string | null
  email: string
  status: string
  notes: string | null
  campaign: string | null
  industry: string | null
  initial_sent_at: string | null
  followup1_sent_at: string | null
  followup2_sent_at: string | null
  replied_at: string | null
  crm_stage?: string | null // Max's Notion Stage, copied back by lib/notion-crm-sync.ts for the scorecard
}

// Plain values read from a Notion row (dates as YYYY-MM-DD, empty as null).
export type CrmRow = {
  id: string
  name: string | null
  email: string | null
  key?: string | null
  stage: string | null
  project: string | null
  lastTouch: string | null
  nextAction: string | null
  nextDate: string | null
}

// Fields the sync may write. undefined = leave alone; null = clear.
export type CrmFields = {
  name?: string
  company?: string
  email?: string
  type?: string
  source?: string
  project?: string
  stage?: string
  lastTouch?: string
  nextAction?: string | null
  nextDate?: string | null
  notes?: string
  key?: string
}

export type CrmAction = { kind: 'create'; fields: CrmFields } | { kind: 'update'; rowId: string; fields: CrmFields } | null

const ENGINE_STAGES = new Set(['', 'New', 'Contacted'])
// Dates are Max's calendar day (New York), so a send at 8pm ET is not filed under tomorrow.
export const nyDay = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })
const day = (s: string | null | undefined) => (!s ? null : s.length === 10 ? s : nyDay(new Date(s)))
const addDays = (iso: string, n: number) => nyDay(new Date(new Date(iso).getTime() + n * DAY))

export const isHandSent = (p: CrmProspect) => (p.notes ?? '').startsWith(MANUAL_TAG)
export const campaignOf = (p: CrmProspect) => p.campaign || AUTOMATED
export const belongsInCrm = (p: CrmProspect) => isHandSent(p) || !!p.replied_at

export function engineStage(p: CrmProspect): string | null {
  switch (p.status) {
    case 'replied': return 'In conversation'
    case 'bounced':
    case 'unsubscribed': return 'Lost'
    case 'exhausted': return 'Paused'
    case 'initial_sent':
    case 'followup1_sent':
    case 'followup2_sent': return 'Contacted'
    default: return null // queued/new: not contacted yet
  }
}

export function lastTouchOf(p: CrmProspect): string | null {
  const dates = [p.initial_sent_at, p.followup1_sent_at, p.followup2_sent_at, p.replied_at].filter(Boolean) as string[]
  return dates.length ? day(dates.sort().pop()) : null
}

export function nextStep(p: CrmProspect): { action: string | null; date: string | null } {
  const stage = engineStage(p)
  if (stage === 'In conversation') return { action: 'Read the reply in Gmail, then set the stage', date: day(p.replied_at) }
  if (stage === 'Lost') return { action: null, date: null }
  if (stage === 'Paused') return { action: 'No reply to the sequence', date: null }
  if (!isHandSent(p)) return { action: 'Automated sequence running', date: null }
  if (!p.initial_sent_at) return { action: null, date: null }
  if (p.status === 'initial_sent') return { action: 'Send follow-up 1 (reply in the Gmail thread)', date: addDays(p.initial_sent_at, HAND_FOLLOWUP_DAYS[0]) }
  if (p.status === 'followup1_sent') return { action: 'Send follow-up 2 (reply in the Gmail thread)', date: addDays(p.initial_sent_at, HAND_FOLLOWUP_DAYS[1]) }
  return { action: 'Sequence done, wait for a reply', date: null }
}

export function firstNote(p: CrmProspect): string {
  const thread = (p.notes ?? '').match(/thread ([0-9a-f]{16})/)?.[1]
  if (isHandSent(p)) {
    const link = thread ? ` Thread: https://mail.google.com/mail/?authuser=max@wexadvisory.com#all/${thread}` : ''
    return `Hand-sent pitch (${campaignOf(p)}), first email ${day(p.initial_sent_at)}.${link}`
  }
  return `Automated cold email${p.industry ? ` (${p.industry})` : ''}, replied ${day(p.replied_at)}. Reply is in the wexadvisory Gmail.`
}

/** Decide what to write for one prospect, given its Notion row (or null). Returns null when nothing changes. */
export function planRow(p: CrmProspect, row: CrmRow | null): CrmAction {
  if (!belongsInCrm(p)) return null
  const stage = engineStage(p)
  if (!stage) return null
  const touch = lastTouchOf(p)
  const next = nextStep(p)

  if (!row) {
    const fields: CrmFields = {
      name: p.contact_name?.trim() || p.business_name,
      company: p.business_name,
      email: p.email,
      type: 'Prospect',
      source: 'Cold email',
      project: campaignOf(p),
      stage,
      notes: firstNote(p),
      key: p.email.toLowerCase(),
    }
    if (touch) fields.lastTouch = touch
    if (next.action) fields.nextAction = next.action
    if (next.date) fields.nextDate = next.date
    return { kind: 'create', fields }
  }

  const fields: CrmFields = {}
  const cur = row.stage ?? ''
  const reply = day(p.replied_at)
  const revived = stage === 'In conversation' && (cur === 'Lost' || cur === 'Paused') && !!reply && (!row.lastTouch || reply > row.lastTouch)
  if (ENGINE_STAGES.has(cur) || revived) {
    if (cur !== stage) fields.stage = stage
    if ((row.nextAction ?? null) !== next.action) fields.nextAction = next.action
    if ((row.nextDate ?? null) !== next.date) fields.nextDate = next.date
  }
  if (touch && (!row.lastTouch || touch > row.lastTouch)) fields.lastTouch = touch
  if (!row.project) fields.project = campaignOf(p)
  return Object.keys(fields).length ? { kind: 'update', rowId: row.id, fields } : null
}

// ---- Campaigns table ----

export const POSITIVE_STAGES = new Set(['In conversation', 'Proposal sent', 'Active', 'Won'])

export type CampaignStats = { campaign: string; started: string | null; sent: number; replies: number; positive: number; breakdown: string }

/** Sent/replies from the engine, positive from Notion stages (Max's judgment after reading a reply). */
export function campaignStats(prospects: CrmProspect[], rows: CrmRow[]): CampaignStats[] {
  const by = new Map<string, CrmProspect[]>()
  for (const p of prospects) {
    if (!p.initial_sent_at) continue
    const c = campaignOf(p)
    by.set(c, [...(by.get(c) ?? []), p])
  }
  return [...by.entries()].map(([campaign, ps]) => {
    const replies = ps.filter((p) => p.replied_at).length
    const positive = rows.filter((r) => r.project === campaign && r.stage && POSITIVE_STAGES.has(r.stage)).length
    const started = ps.map((p) => day(p.initial_sent_at)!).sort()[0] ?? null
    return { campaign, started, sent: ps.length, replies, positive, breakdown: campaign === AUTOMATED ? industryBreakdown(ps) : '' }
  }).sort((a, b) => (a.started ?? '').localeCompare(b.started ?? ''))
}

/** Only industries with 5+ replies are compared; below that the numbers are noise. */
export function industryBreakdown(ps: CrmProspect[], minReplies = 5): string {
  const m = new Map<string, { sent: number; replies: number }>()
  for (const p of ps) {
    const k = p.industry || 'unknown'
    const v = m.get(k) ?? { sent: 0, replies: 0 }
    v.sent++
    if (p.replied_at) v.replies++
    m.set(k, v)
  }
  const ready = [...m.entries()].filter(([, v]) => v.replies >= minReplies)
  if (ready.length) return ready.map(([k, v]) => `${k}: ${v.replies}/${v.sent} replied`).join('; ')
  const top = [...m.entries()].sort((a, b) => b[1].replies - a[1].replies || b[1].sent - a[1].sent)[0]
  return `No industry has ${minReplies}+ replies yet, so none can be compared${top ? ` (most: ${top[0]}, ${top[1].replies} of ${top[1].sent})` : ''}.`
}
