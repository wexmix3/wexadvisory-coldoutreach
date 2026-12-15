// Pure numbers for the Monday cold-email scorecard (app/api/scorecard does the I/O and the email).
// Type-only imports, so it still runs under plain `node` (type stripping): see scripts/scorecard.test.mts.
//
// Rules (aios SCORECARD GO, Max approved 2026-12-09):
// - A reply's meaning: Max's Notion stage wins (Proposal sent / Active / Won = interested; Lost = not interested),
//   otherwise the reply-scan tag (rule or Claude Haiku). A reply with neither is "untagged": counted, never guessed.
// - Every breakdown shows its sample size. Below MIN_N first emails a row is labelled directional.
// - Kill rule: at 300 first emails, fewer than 1 interested reply per 100 first emails = stop the campaign.
import type { Need, Report, Section } from './report-email'

export const MIN_N = 30
export const KILL_AT = 300
export const KILL_PER_100 = 1
export const DEAL_STAGES = new Set(['Proposal sent', 'Active', 'Won'])

export type ScoreProspect = {
  id: string
  status: string
  industry: string | null
  source_keyword: string | null
  initial_sent_at: string | null
  replied_at: string | null
  unsubscribed_at: string | null
  reply_category: string | null
  crm_stage: string | null
}
export type ScoreSend = { prospect_id: string; template_type: string; status: string; sent_at: string; finding_kind: string | null }
export type ScoreRun = { ran_at: string; searches: number; added: number; reasons: Record<string, number>; judge_calls: number; judge_rejected: number }

export type Meaning = 'interested' | 'not_interested' | 'wrong_person' | 'auto_reply' | 'unclear' | 'untagged'

export function replyMeaning(p: ScoreProspect): Meaning | null {
  if (!p.replied_at) return null
  if (p.crm_stage && DEAL_STAGES.has(p.crm_stage)) return 'interested'
  if (p.crm_stage === 'Lost') return 'not_interested'
  const c = p.reply_category
  return c === 'interested' || c === 'not_interested' || c === 'wrong_person' || c === 'auto_reply' || c === 'unclear' ? c : 'untagged'
}

// "E-commerce (Shopify): skincare" -> "skincare". The first hand import (12-04) carries no category.
export const categoryOf = (industry: string | null) => industry?.match(/:\s*(.+)$/)?.[1]?.trim() || 'first import (no category)'

export type Row = { key: string; emailed: number; replies: number; interested: number; directional: boolean }
const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0)
export const per100 = (n: number, d: number) => rate(n, d)

function group(ps: ScoreProspect[], keyOf: (p: ScoreProspect) => string): Row[] {
  const m = new Map<string, Row>()
  for (const p of ps) {
    if (!p.initial_sent_at) continue
    const k = keyOf(p)
    const r = m.get(k) ?? { key: k, emailed: 0, replies: 0, interested: 0, directional: true }
    r.emailed++
    if (p.replied_at) r.replies++
    if (replyMeaning(p) === 'interested') r.interested++
    m.set(k, r)
  }
  return [...m.values()].map((r) => ({ ...r, directional: r.emailed < MIN_N })).sort((a, b) => b.emailed - a.emailed || a.key.localeCompare(b.key))
}

// Which email a reply came after: the last send to that prospect at or before the reply.
export function replyStep(p: ScoreProspect, sends: ScoreSend[]): string | null {
  if (!p.replied_at) return null
  const at = new Date(p.replied_at).getTime()
  const last = sends
    .filter((s) => s.prospect_id === p.id && s.status !== 'failed' && new Date(s.sent_at).getTime() <= at)
    .sort((a, b) => b.sent_at.localeCompare(a.sent_at))[0]
  return last?.template_type ?? null
}

export type Scorecard = {
  funnel: { found: number; held: number; queued: number; emailed: number; replied: number; interested: number; deals: number; optedOut: number; bounced: number }
  meanings: Record<Meaning, number>
  byCategory: Row[]
  byOpener: Row[]
  byKeyword: Row[]
  byStep: { step: string; sent: number; replies: number }[]
  kill: { emailed: number; interested: number; per100: number; evaluated: boolean; met: boolean; remaining: number; weeksLeft: number | null }
  sentLast7: number
  prospecting: { runs: { day: string; searches: number; added: number; reviewPass: string }[]; topReasons: [string, number][] }
}

export function buildScorecard(ps: ScoreProspect[], sends: ScoreSend[], runs: ScoreRun[], now = new Date()): Scorecard {
  const emailedPs = ps.filter((p) => p.initial_sent_at)
  const meanings: Record<Meaning, number> = { interested: 0, not_interested: 0, wrong_person: 0, auto_reply: 0, unclear: 0, untagged: 0 }
  for (const p of ps) { const m = replyMeaning(p); if (m) meanings[m]++ }

  // Opener = the finding_kind on that prospect's first email (copied at send, migration 035).
  const opener = new Map<string, string>()
  for (const s of sends) if (s.template_type === 'initial' && s.status !== 'failed') opener.set(s.prospect_id, s.finding_kind ?? 'unknown')

  const stepSent = new Map<string, number>()
  for (const s of sends) if (s.status === 'sent' || s.status === 'bounced') stepSent.set(s.template_type, (stepSent.get(s.template_type) ?? 0) + 1)
  const stepReplies = new Map<string, number>()
  for (const p of ps) { const st = replyStep(p, sends); if (st) stepReplies.set(st, (stepReplies.get(st) ?? 0) + 1) }
  const byStep = ['initial', 'followup1', 'followup2'].map((step) => ({ step, sent: stepSent.get(step) ?? 0, replies: stepReplies.get(step) ?? 0 }))

  const interested = meanings.interested
  const emailed = emailedPs.length
  const weekAgo = now.getTime() - 7 * 86_400_000
  const sentLast7 = emailedPs.filter((p) => new Date(p.initial_sent_at!).getTime() >= weekAgo).length
  const remaining = Math.max(0, KILL_AT - emailed)
  const evaluated = emailed >= KILL_AT

  const recent = [...runs].sort((a, b) => b.ran_at.localeCompare(a.ran_at))
  const reasons = new Map<string, number>()
  for (const r of recent.slice(0, 4)) for (const [k, v] of Object.entries(r.reasons ?? {})) reasons.set(k, (reasons.get(k) ?? 0) + v)

  return {
    funnel: {
      found: ps.length,
      held: ps.filter((p) => p.status === 'held').length,
      queued: ps.filter((p) => p.status === 'queued').length,
      emailed,
      replied: ps.filter((p) => p.replied_at).length,
      interested,
      deals: ps.filter((p) => p.crm_stage && DEAL_STAGES.has(p.crm_stage)).length,
      optedOut: ps.filter((p) => p.unsubscribed_at).length,
      bounced: ps.filter((p) => p.status === 'bounced').length,
    },
    meanings,
    byCategory: group(ps, (p) => categoryOf(p.industry)),
    byOpener: group(ps, (p) => opener.get(p.id) ?? 'unknown'),
    byKeyword: group(ps, (p) => p.source_keyword ?? 'hand import (no keyword)'),
    byStep,
    kill: {
      emailed, interested, per100: per100(interested, emailed), evaluated,
      met: evaluated && per100(interested, emailed) < KILL_PER_100,
      remaining, weeksLeft: remaining === 0 ? 0 : sentLast7 ? Math.ceil(remaining / sentLast7) : null,
    },
    sentLast7,
    prospecting: {
      runs: recent.slice(0, 6).map((r) => ({
        day: r.ran_at.slice(0, 10), searches: r.searches, added: r.added,
        reviewPass: r.judge_calls ? `${r.judge_calls - r.judge_rejected}/${r.judge_calls}` : 'n/a',
      })),
      topReasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6),
    },
  }
}

// ---- Email: the scorecard in the shared report layout (lib/report-email.ts) ----
// Kept in this file so the Node table tests can import it without a bundler.

export type SearchDay = { day: string; searches: number; founders: number; candidates: number; imported: number }

const OPENER: Record<string, string> = { sold_out: 'Products sold out', sizes_out: 'Sizes or options sold out', none: 'No finding', unknown: 'Not recorded' }
const STEP: Record<string, string> = { initial: 'First email', followup1: 'Follow-up 1', followup2: 'Follow-up 2' }
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 1000) / 10}%` : '-')
const short = (iso: string) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export function scorecardSubject(s: Scorecard): string {
  const f = s.funnel, k = s.kill
  return `Cold email scorecard: ${f.emailed} sent, ${f.replied} repl${f.replied === 1 ? 'y' : 'ies'}, ${f.interested} interested${k.met ? ' - KILL RULE MET' : k.evaluated ? '' : ` (${k.remaining} to the ${KILL_AT} read)`}`
}

function splitSection(heading: string, rows: Row[], label: (k: string) => string = cap): Section | null {
  if (!rows.length) return null
  const allSmall = rows.every((r) => r.directional)
  return {
    heading,
    table: { columns: ['', 'Sent', 'Replied', 'Interested'], rows: rows.map((r) => [label(r.key), r.emailed, `${r.replies} (${pct(r.replies, r.emailed)})`, r.interested]) },
    note: allSmall ? `Every row is under ${MIN_N} first emails, so read these as hints, not results.` : rows.some((r) => r.directional) ? `Rows under ${MIN_N} first emails are hints only.` : undefined,
  }
}

export function buildScorecardReport(campaign: string, s: Scorecard, searchDays: SearchDay[], now = new Date()): Report {
  const f = s.funnel, k = s.kill, m = s.meanings
  const needs: Need[] = []
  if (k.met) needs.push({ text: `Kill rule met: ${k.interested} interested in ${k.emailed} first emails (${k.per100} per 100, the rule is under ${KILL_PER_100}). Stop this campaign or change the offer.` })
  if (m.untagged) needs.push({ text: `${m.untagged} repl${m.untagged === 1 ? 'y is' : 'ies are'} untagged because the automatic read failed. Read ${m.untagged === 1 ? 'it' : 'them'} in Gmail and set the Notion stage.` })
  if (m.unclear) needs.push({ text: `${m.unclear} repl${m.unclear === 1 ? 'y' : 'ies'} the automatic read called unclear. Worth a look in Gmail.` })
  const bounceRate = f.emailed ? f.bounced / f.emailed : 0
  if (bounceRate > 0.03) needs.push({ text: `Bounce rate is ${pct(f.bounced, f.emailed)}, above 3%, which risks your sender reputation. Check the email-finding step.` })
  const lastRun = s.prospecting.runs[0]
  if (lastRun && lastRun.added < 10) needs.push({ text: `The last prospecting run added ${lastRun.added} stores, and the send ramp needs 10 a week.` })

  const headline = k.met
    ? `Kill rule met at ${k.emailed} first emails: ${k.interested} interested.`
    : k.evaluated
      ? `Kill rule passed at ${k.emailed} first emails with ${k.per100} interested per 100. Keep going.`
      : `${k.emailed} of ${KILL_AT} first emails sent, ${f.replied} repl${f.replied === 1 ? 'y' : 'ies'}, ${f.interested} interested so far.`

  const facts: string[] = []
  if (!k.evaluated) facts.push(`The kill rule is read at ${KILL_AT} first emails${k.weeksLeft != null ? `, about ${k.weeksLeft} week${k.weeksLeft === 1 ? '' : 's'} away at last week's pace of ${s.sentLast7}` : ', and nothing was sent in the last 7 days'}.`)
  const splits = [...s.byCategory, ...s.byOpener, ...s.byKeyword]
  if (splits.length && splits.every((r) => r.directional)) facts.push(`Every split below is under ${MIN_N} first emails, so none is a signal yet. Don't change the email based on them.`)
  if (!lastRun && !searchDays.length) facts.push('No prospecting runs recorded yet.')

  const sections: Section[] = []
  if (facts.length) sections.push({ heading: 'What it says', bullets: facts })
  sections.push({ heading: 'Funnel', rows: [
    { label: 'Found (in the campaign)', value: f.found }, { label: 'Held at review', value: f.held }, { label: 'Queued', value: f.queued },
    { label: 'Emailed (first email)', value: f.emailed }, { label: 'Replied', value: f.replied }, { label: 'Interested', value: f.interested, tone: f.interested ? 'good' : undefined },
    { label: 'Proposal or later (Notion)', value: f.deals, tone: f.deals ? 'good' : undefined },
  ] })
  sections.push({ heading: 'Replies by meaning', rows: [
    { label: 'Interested', value: m.interested }, { label: 'Not interested', value: m.not_interested }, { label: 'Wrong person', value: m.wrong_person },
    { label: 'Auto-reply', value: m.auto_reply }, { label: 'Unclear', value: m.unclear, tone: m.unclear ? 'warn' : undefined }, { label: 'Untagged', value: m.untagged, tone: m.untagged ? 'warn' : undefined },
    { label: 'Opted out', value: f.optedOut }, { label: 'Bounced', value: f.bounced, tone: bounceRate > 0.03 ? 'bad' : undefined },
  ], note: 'Meaning comes from your Notion stage when set (Proposal sent, Active, Won = interested; Lost = not interested), otherwise from the automatic read.' })
  sections.push({ heading: 'By email in the sequence', table: { columns: ['', 'Sent', 'Replies after it'], rows: s.byStep.map((x) => [STEP[x.step] ?? x.step, x.sent, `${x.replies} (${pct(x.replies, x.sent)})`]) } })
  for (const sec of [splitSection('By category', s.byCategory), splitSection('By opener (what the first email quoted)', s.byOpener, (key) => OPENER[key] ?? cap(key)), splitSection('By search keyword', s.byKeyword)]) if (sec) sections.push(sec)
  if (s.prospecting.runs.length) sections.push({ heading: 'Prospecting runs', table: { columns: ['Run', 'Searches', 'Added', 'Passed review'], rows: s.prospecting.runs.map((r) => [short(r.day), r.searches, r.added, r.reviewPass]) } })
  if (searchDays.length) sections.push({ heading: 'Founder searches by day', table: { columns: ['Day', 'Searches', 'Founders', 'Passed', 'Added'], rows: searchDays.map((d) => [short(d.day), d.searches, d.founders, d.candidates, d.imported]) } })
  if (s.prospecting.topReasons.length) sections.push({ heading: 'Why stores were dropped (last 4 runs)', rows: s.prospecting.topReasons.map(([r, n]) => ({ label: cap(r), value: n })) })

  return {
    agent: `Cold email scorecard: ${campaign}`,
    date: now.toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }),
    status: k.met ? 'problem' : needs.length ? 'attention' : 'ok',
    headline,
    needs,
    stats: [
      { label: 'First emails sent', value: `${k.emailed} of ${KILL_AT}` },
      { label: 'Replies', value: f.replied, note: pct(f.replied, f.emailed) },
      { label: 'Interested', value: f.interested },
      { label: 'Sent in the last 7 days', value: s.sentLast7 },
    ],
    sections,
    footer: 'Sent by the outreach engine every Monday. All time for this campaign: first emails, replies and Notion stages as of this morning.',
  }
}
