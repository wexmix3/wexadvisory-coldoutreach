// Pure numbers for the Monday cold-email scorecard (app/api/scorecard does the I/O and the email).
// No imports, so it runs under plain `node` (type stripping): see scripts/scorecard.test.mts.
//
// Rules (aios SCORECARD GO, Max approved 2026-12-09):
// - A reply's meaning: Max's Notion stage wins (Proposal sent / Active / Won = interested; Lost = not interested),
//   otherwise the reply-scan tag (rule or Claude Haiku). A reply with neither is "untagged": counted, never guessed.
// - Every breakdown shows its sample size. Below MIN_N first emails a row is labelled directional.
// - Kill rule: at 300 first emails, fewer than 1 interested reply per 100 first emails = stop the campaign.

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
