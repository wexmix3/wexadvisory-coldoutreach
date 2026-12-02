// Table tests for lib/crm-plan.ts. Run: node scripts/crm-plan.test.mts (Node 22.6+ strips the types).
import assert from 'node:assert/strict'
import { planRow, engineStage, campaignStats, industryBreakdown, AUTOMATED, type CrmProspect, type CrmRow } from '../lib/crm-plan.ts'

const base: CrmProspect = {
  id: 'p1', business_name: 'NOPALERA', contact_name: 'Sandra', email: 'Sandra@nopalera.co', status: 'followup2_sent',
  notes: '[manual-gmail 2026-11-22] ChatGPT agent pitch (B-284), hand-sent from Gmail, thread 1a20577ac3181712.',
  campaign: 'ChatGPT agent', industry: null,
  initial_sent_at: '2026-11-22T23:03:33Z', followup1_sent_at: '2026-11-27T05:16:41Z', followup2_sent_at: '2026-12-02T23:00:00Z', replied_at: null,
}
const row = (o: Partial<CrmRow>): CrmRow => ({ id: 'r1', name: 'x', email: 'sandra@nopalera.co', stage: 'Contacted', project: 'ChatGPT agent', lastTouch: '2026-11-27', nextAction: null, nextDate: null, ...o })
let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }

t('new hand-sent pitch is created as Contacted with campaign, key, thread link', () => {
  const a = planRow(base, null)
  assert.equal(a?.kind, 'create')
  if (a?.kind !== 'create') return
  assert.equal(a.fields.stage, 'Contacted')
  assert.equal(a.fields.project, 'ChatGPT agent')
  assert.equal(a.fields.key, 'sandra@nopalera.co')
  assert.equal(a.fields.lastTouch, '2026-12-02')
  assert.match(a.fields.notes!, /#all\/1a20577ac3181712/)
  assert.equal(a.fields.nextAction, 'Sequence done, wait for a reply')
})

t('automated prospect with no reply never gets a row', () => {
  assert.equal(planRow({ ...base, notes: 'auto', campaign: null }, null), null)
})

t('automated replier is created In conversation under the automated campaign', () => {
  const a = planRow({ ...base, notes: null, campaign: null, status: 'replied', replied_at: '2026-10-13T15:00:00Z', industry: 'Coworking spaces' }, null)
  assert.equal(a?.kind, 'create')
  if (a?.kind !== 'create') return
  assert.equal(a.fields.stage, 'In conversation')
  assert.equal(a.fields.project, AUTOMATED)
})

t('engine moves New -> Contacted and sets next step', () => {
  const a = planRow({ ...base, status: 'initial_sent', followup1_sent_at: null, followup2_sent_at: null }, row({ stage: 'New' }))
  assert.equal(a?.kind, 'update')
  if (a?.kind !== 'update') return
  assert.equal(a.fields.stage, 'Contacted')
  assert.equal(a.fields.nextDate, '2026-11-25')
})

t('Max-owned stage is never changed, only Last touch moves forward', () => {
  const a = planRow({ ...base, status: 'followup2_sent' }, row({ stage: 'Proposal sent', nextAction: 'Call Thu', nextDate: '2026-12-10' }))
  assert.equal(a?.kind, 'update')
  if (a?.kind !== 'update') return
  assert.deepEqual(Object.keys(a.fields), ['lastTouch'])
})

t('Last touch never moves backward', () => {
  const a = planRow(base, row({ lastTouch: '2026-12-05', nextAction: 'Sequence done, wait for a reply' }))
  assert.equal(a, null)
})

t('Lost row stays Lost on an old reply (Legend case)', () => {
  const p = { ...base, status: 'replied', replied_at: '2026-12-01T20:00:00Z', followup1_sent_at: null, followup2_sent_at: null, initial_sent_at: '2026-12-01T19:00:00Z' }
  assert.equal(planRow(p, row({ stage: 'Lost', lastTouch: '2026-12-01' })), null)
})

t('a newer reply revives a Paused row to In conversation', () => {
  const p = { ...base, status: 'replied', replied_at: '2026-12-20T15:00:00Z' }
  const a = planRow(p, row({ stage: 'Paused', lastTouch: '2026-12-02' }))
  assert.equal(a?.kind === 'update' && a.fields.stage, 'In conversation')
})

t('exhausted -> Paused, bounced -> Lost, queued -> nothing', () => {
  assert.equal(engineStage({ ...base, status: 'exhausted' }), 'Paused')
  assert.equal(engineStage({ ...base, status: 'bounced' }), 'Lost')
  assert.equal(engineStage({ ...base, status: 'queued' }), null)
})

t('blank project is filled, set project is kept', () => {
  const a = planRow(base, row({ project: null, lastTouch: '2026-12-02', nextAction: 'Sequence done, wait for a reply' }))
  assert.equal(a?.kind === 'update' && a.fields.project, 'ChatGPT agent')
  assert.equal(planRow(base, row({ project: 'Weekly Money Report', lastTouch: '2026-12-02', nextAction: 'Sequence done, wait for a reply' })), null)
})

t('campaign stats: positive comes from Notion stages, not from replies', () => {
  const ps = [base, { ...base, id: 'p2', email: 'b@x.com', replied_at: '2026-12-01T00:00:00Z', status: 'replied' }, { ...base, id: 'p3', email: 'c@x.com', notes: null, campaign: null }]
  const s = campaignStats(ps, [row({ stage: 'Lost' }), row({ id: 'r2', stage: 'In conversation' })])
  const c = s.find((x) => x.campaign === 'ChatGPT agent')!
  assert.deepEqual([c.sent, c.replies, c.positive], [2, 1, 1])
  assert.equal(s.find((x) => x.campaign === AUTOMATED)!.sent, 1)
})

t('industry breakdown refuses to rank below 5 replies', () => {
  const ps = Array.from({ length: 20 }, (_, i) => ({ ...base, id: `i${i}`, industry: i < 10 ? 'Law firms' : 'Dental offices', replied_at: i === 3 ? '2026-10-01' : null }))
  assert.match(industryBreakdown(ps), /^No industry has 5\+ replies yet/)
})

t('dates are New York days: a 9pm ET send is not filed under tomorrow', () => {
  const a = planRow({ ...base, followup2_sent_at: '2026-12-03T02:00:00Z' }, null)
  assert.equal(a?.kind === 'create' && a.fields.lastTouch, '2026-12-02')
})

console.log(`${n} passed`)
