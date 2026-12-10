// Table tests for lib/scorecard.ts. Run: node --no-warnings scripts/scorecard.test.mts (Node 22.6+ strips the types).
// Fixture shapes copied from live rows (2026-12-09): industry "E-commerce (Shopify): skincare" for job-added rows,
// "E-commerce (Shopify)" for the 12-04 hand import, finding_kind sold_out | sizes_out, template variant 21.
import assert from 'node:assert/strict'
import { buildScorecard, replyMeaning, replyStep, categoryOf, MIN_N, KILL_AT, type ScoreProspect, type ScoreSend } from '../lib/scorecard.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }

const P = (o: Partial<ScoreProspect> & { id: string }): ScoreProspect => ({
  status: 'initial_sent', industry: 'E-commerce (Shopify)', source_keyword: null, initial_sent_at: '2026-12-07T19:00:00Z',
  replied_at: null, unsubscribed_at: null, reply_category: null, crm_stage: null, ...o,
})
const S = (prospect_id: string, template_type: string, sent_at: string, finding_kind: string | null = null): ScoreSend =>
  ({ prospect_id, template_type, status: 'sent', sent_at, finding_kind })

t('category comes from the industry suffix; the hand import has none', () => {
  assert.equal(categoryOf('E-commerce (Shopify): skincare'), 'skincare')
  assert.equal(categoryOf('E-commerce (Shopify)'), 'first import (no category)')
  assert.equal(categoryOf(null), 'first import (no category)')
})

t('Notion stage overrides the automatic tag both ways; no tag and no stage = untagged, never guessed', () => {
  const r = '2026-12-10T15:00:00Z'
  assert.equal(replyMeaning(P({ id: 'a' })), null)
  assert.equal(replyMeaning(P({ id: 'a', replied_at: r })), 'untagged')
  assert.equal(replyMeaning(P({ id: 'a', replied_at: r, reply_category: 'not_interested', crm_stage: 'Proposal sent' })), 'interested')
  assert.equal(replyMeaning(P({ id: 'a', replied_at: r, reply_category: 'interested', crm_stage: 'Lost' })), 'not_interested')
  assert.equal(replyMeaning(P({ id: 'a', replied_at: r, reply_category: 'interested', crm_stage: 'In conversation' })), 'interested')
  assert.equal(replyMeaning(P({ id: 'a', replied_at: r, reply_category: 'something new' })), 'untagged')
})

t('a reply is credited to the last email sent before it', () => {
  const p = P({ id: 'a', replied_at: '2026-12-15T12:00:00Z' })
  const sends = [S('a', 'initial', '2026-12-07T19:00:00Z'), S('a', 'followup1', '2026-12-14T19:00:00Z'), S('a', 'followup2', '2026-12-20T19:00:00Z')]
  assert.equal(replyStep(p, sends), 'followup1')
  assert.equal(replyStep(P({ id: 'a' }), sends), null)
})

t('funnel counts every stage and splits carry their sample size', () => {
  const ps = [
    P({ id: '1', industry: 'E-commerce (Shopify): skincare', source_keyword: 'skincare', replied_at: '2026-12-09T10:00:00Z', reply_category: 'interested', status: 'replied' }),
    P({ id: '2', industry: 'E-commerce (Shopify): skincare', source_keyword: 'skincare', replied_at: '2026-12-09T10:00:00Z', unsubscribed_at: '2026-12-09T10:00:00Z', reply_category: 'not_interested', status: 'unsubscribed' }),
    P({ id: '3' }),
    P({ id: '4', status: 'queued', initial_sent_at: null }),
    P({ id: '5', status: 'held', initial_sent_at: null }),
    P({ id: '6', status: 'bounced' }),
  ]
  const sends = [S('1', 'initial', '2026-12-07T19:00:00Z', 'sold_out'), S('2', 'initial', '2026-12-07T19:00:00Z', 'sizes_out'), S('3', 'initial', '2026-12-08T19:00:00Z', 'sold_out'), S('6', 'initial', '2026-12-08T19:00:00Z', 'sold_out')]
  const s = buildScorecard(ps, sends, [], new Date('2026-12-14T13:45:00Z'))
  assert.deepEqual(s.funnel, { found: 6, held: 1, queued: 1, emailed: 4, replied: 2, interested: 1, deals: 0, optedOut: 1, bounced: 1 })
  const skin = s.byCategory.find((r) => r.key === 'skincare')!
  assert.equal(skin.emailed, 2); assert.equal(skin.replies, 2); assert.equal(skin.interested, 1); assert.equal(skin.directional, true)
  const sold = s.byOpener.find((r) => r.key === 'sold_out')!
  assert.equal(sold.emailed, 3); assert.equal(sold.interested, 1)
  assert.equal(s.byKeyword.find((r) => r.key === 'hand import (no keyword)')?.emailed, 2)
  assert.equal(s.byStep.find((x) => x.step === 'initial')?.replies, 2)
  // Totals across a split always equal the emailed count.
  for (const split of [s.byCategory, s.byOpener, s.byKeyword]) assert.equal(split.reduce((a, r) => a + r.emailed, 0), s.funnel.emailed)
})

t(`a split stops being directional at n=${MIN_N}`, () => {
  const ps = Array.from({ length: MIN_N }, (_, i) => P({ id: `p${i}`, industry: 'E-commerce (Shopify): coffee' }))
  assert.equal(buildScorecard(ps, [], []).byCategory[0].directional, false)
  assert.equal(buildScorecard(ps.slice(1), [], []).byCategory[0].directional, true)
})

t(`kill rule is only read at ${KILL_AT} first emails, and is met under 1 interested per 100`, () => {
  const many = (k: number, interested: number) => Array.from({ length: k }, (_, i) =>
    P({ id: `p${i}`, ...(i < interested ? { replied_at: '2026-12-20T10:00:00Z', reply_category: 'interested' } : {}) }))
  const early = buildScorecard(many(299, 0), [], []).kill
  assert.equal(early.evaluated, false); assert.equal(early.met, false); assert.equal(early.remaining, 1)
  const dead = buildScorecard(many(300, 2), [], []).kill
  assert.equal(dead.evaluated, true); assert.equal(dead.met, true)
  const alive = buildScorecard(many(300, 3), [], []).kill
  assert.equal(alive.met, false)
})

t('weeks-to-300 uses last 7 days of first emails; none sent = unknown, not zero', () => {
  const now = new Date('2026-12-14T13:45:00Z')
  const ps = [P({ id: 'a', initial_sent_at: '2026-12-10T19:00:00Z' }), P({ id: 'b', initial_sent_at: '2026-12-01T19:00:00Z' })]
  const k = buildScorecard(ps, [], [], now).kill
  assert.equal(k.remaining, 298); assert.equal(k.weeksLeft, 298)
  assert.equal(buildScorecard([P({ id: 'b', initial_sent_at: '2026-12-01T19:00:00Z' })], [], [], now).kill.weeksLeft, null)
})

t('prospecting: newest run first, review pass shown as passed/calls, reasons summed over the last 4 runs', () => {
  const runs = [
    { ran_at: '2026-12-12T15:00:00Z', searches: 24, added: 8, reasons: { reseller: 5, 'no Shopify store found': 30 }, judge_calls: 10, judge_rejected: 3 },
    { ran_at: '2026-12-19T15:00:00Z', searches: 24, added: 12, reasons: { reseller: 2 }, judge_calls: 0, judge_rejected: 0 },
  ]
  const p = buildScorecard([], [], runs).prospecting
  assert.equal(p.runs[0].day, '2026-12-19'); assert.equal(p.runs[0].reviewPass, 'n/a'); assert.equal(p.runs[1].reviewPass, '7/10')
  assert.deepEqual(p.topReasons[0], ['no Shopify store found', 30]); assert.deepEqual(p.topReasons[1], ['reseller', 7])
})

console.log(`${n} passed`)
