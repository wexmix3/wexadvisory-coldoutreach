// Tests for the shared report layout (lib/report-email.ts) and the daily outreach report (lib/daily-report.ts).
// Run: node --no-warnings scripts/report-email.test.mts
// Fixture numbers copied from the real Dec 15 2026 "Outreach: 6 sent today" email.
import assert from 'node:assert/strict'
import { renderReportHtml, renderReportText, type Report } from '../lib/report-email.ts'
import { buildDailyReport, dailySubject, type DailyEmailInput } from '../lib/daily-report.ts'
import { buildScorecardReport, scorecardSubject, type Scorecard } from '../lib/scorecard.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }

const base = (): DailyEmailInput => ({
  total_sent: 6, total_failed: 0, date: '2026-12-15', last_sent_at: '2026-12-15T14:54:00Z',
  by_template: [{ template_type: 'initial', sent: 0, failed: 0 }, { template_type: 'followup1', sent: 6, failed: 0 }, { template_type: 'followup2', sent: 0, failed: 0 }],
  supply: { added_today: 0, added_today_named: 0, added_today_from_hunter: 0, ready_to_send: 37, owner_searched: 0, owner_found: 0, reapproach_checked: 0, reapproach_candidates: 0, reapproach_queued: 0 },
  manual: { text: 'Hand-sent pitches (2): 1 followup2_sent, 1 replied', failed: false, newReply: false, rows: [
    { business: 'Acme', contact: 'Ann', status: 'followup2_sent', sent: '', fu1: '', fu2: '', reply: '', next: '', due_today: false, new_reply: false, changed: [] },
    { business: 'Beta', contact: 'Bo', status: 'replied', sent: '', fu1: '', fu2: '', reply: '', next: '', due_today: false, new_reply: false, changed: [] },
  ] },
  crm: { text: 'Notion CRM: 0 added', failed: false, result: { created: [], updated: [], unchanged: 25, skipped: [], failed: [], campaigns: [], summary: '', stagesCopied: 0,
    campaignStats: [{ campaign: 'SEO pitch', sent: 3, replies: 0, positive: 0 }, { campaign: 'Cold email (automated)', sent: 930, replies: 4, positive: 0 }] } },
  ramp: { paused: false, line: 'Stage 2 of 4 (6 to 9 a day), since 2026-12-14' },
})

t('a normal day is on track, nothing needs Max, subject unchanged', () => {
  const i = base(); const r = buildDailyReport(i)
  assert.equal(r.status, 'ok'); assert.equal(r.needs.length, 0)
  assert.equal(r.headline, '6 emails went out (6 follow-up 1). Nothing failed.')
  assert.equal(dailySubject(i), 'Outreach: 6 sent today · 2026-12-15')
  assert.equal(r.date, 'Tue, Dec 15')
})

t('campaigns are sorted by emails sent, biggest first', () => {
  const r = buildDailyReport(base())
  const s = r.sections!.find((x) => x.heading === 'Campaigns, all time')!
  assert.ok('table' in s); assert.equal(s.table.rows[0][0], 'Cold email (automated)')
})

t('no sends is a problem with an action', () => {
  const i = { ...base(), total_sent: 0 }; const r = buildDailyReport(i)
  assert.equal(r.status, 'problem'); assert.match(r.needs[0].text, /No outreach emails went out/)
  assert.equal(dailySubject(i), 'Outreach: ⚠️ No sends today · 2026-12-15')
})

t('a new reply and due follow-ups need Max', () => {
  const i = base(); i.manual.newReply = true
  i.manual.rows![1].new_reply = true; i.manual.rows![0].due_today = true
  const r = buildDailyReport(i)
  assert.equal(r.status, 'attention'); assert.equal(r.needs.length, 2)
  assert.match(r.needs[0].text, /Beta \(Bo\)/); assert.match(r.needs[1].text, /Acme/)
})

t('a failed sync or paused Gmail is a problem and keeps its message', () => {
  const i = base(); i.crm.failed = true; i.crm.text = 'Notion CRM sync FAILED: boom'; i.crm.rampPaused = true; i.ramp = { paused: true, line: 'Gmail sending paused since 2026-12-15: bounces' }
  const r = buildDailyReport(i)
  assert.equal(r.status, 'problem'); assert.ok(r.needs.some((x) => x.text.includes('boom'))); assert.ok(r.needs.some((x) => x.text.includes('bounces')))
  assert.match(dailySubject(i), /Notion sync failed · ⚠️ Gmail sending paused/)
})

t('html escapes values and keeps the fixed order', () => {
  const rep: Report = { agent: 'A<b>', date: 'Mon, Dec 15', status: 'attention', headline: 'x & y', needs: [{ text: '<script>', due: 'today' }],
    stats: [{ label: 'One', value: 1 }], sections: [{ heading: 'Rows', rows: [{ label: 'k', value: 'v' }] }], footer: 'f' }
  const h = renderReportHtml(rep)
  assert.ok(!h.includes('<script>')); assert.ok(h.includes('&lt;script&gt;')); assert.ok(h.includes('A&lt;b&gt;'))
  const order = ['x &amp; y', 'What needs you', '>1<', '>Rows<', '>f<'].map((s) => h.indexOf(s))
  assert.ok(order.every((v, k) => v > 0 && (k === 0 || v > order[k - 1])), `order ${order}`)
})

t('plain text has the same order and says when nothing needs Max', () => {
  const txt = renderReportText(buildDailyReport(base()))
  const at = ['On track', 'Nothing needs you today.', 'KEY NUMBERS', 'SENDING', 'FINDING PROSPECTS', 'CAMPAIGNS, ALL TIME', 'HAND-SENT PITCHES (2)', 'NOTION CRM'].map((s) => txt.indexOf(s))
  assert.ok(at.every((v, k) => v >= 0 && (k === 0 || v > at[k - 1])), `order ${at}`)
})

// Dec 14 2026 scorecard numbers.
const card = (): Scorecard => ({
  funnel: { found: 58, held: 16, queued: 18, emailed: 24, replied: 0, interested: 0, deals: 0, optedOut: 0, bounced: 0 },
  meanings: { interested: 0, not_interested: 0, wrong_person: 0, auto_reply: 0, unclear: 0, untagged: 0 },
  byCategory: [{ key: 'coffee', emailed: 3, replies: 0, interested: 0, directional: true }],
  byOpener: [{ key: 'sold_out', emailed: 18, replies: 0, interested: 0, directional: true }],
  byKeyword: [],
  byStep: [{ step: 'initial', sent: 24, replies: 0 }, { step: 'followup1', sent: 0, replies: 0 }, { step: 'followup2', sent: 0, replies: 0 }],
  kill: { emailed: 24, interested: 0, per100: 0, evaluated: false, met: false, remaining: 276, weeksLeft: 12 },
  sentLast7: 24,
  prospecting: { runs: [{ day: '2026-12-13', searches: 24, added: 12, reviewPass: '16/30' }], topReasons: [['no Shopify store found', 865]] },
})

t('scorecard: quiet week is on track, subject unchanged, splits flagged as hints', () => {
  const r = buildScorecardReport('Shopify brands', card(), [], new Date('2026-12-14T14:00:00Z'))
  assert.equal(r.status, 'ok'); assert.equal(r.needs.length, 0)
  assert.equal(scorecardSubject(card()), 'Cold email scorecard: 24 sent, 0 replies, 0 interested (276 to the 300 read)')
  const cat = r.sections!.find((s) => s.heading === 'By category')!
  assert.match(cat.note ?? '', /hints/)
  assert.equal(r.sections!.find((s) => s.heading === 'By search keyword'), undefined)
})

t('scorecard: kill rule, untagged replies and a thin run need Max', () => {
  const c = card(); c.kill = { ...c.kill, evaluated: true, met: true, emailed: 300, per100: 0 }; c.meanings.untagged = 2; c.prospecting.runs[0].added = 4
  const r = buildScorecardReport('Shopify brands', c, [])
  assert.equal(r.status, 'problem'); assert.equal(r.needs.length, 3)
  assert.match(r.needs[0].text, /Kill rule met/); assert.match(r.needs[1].text, /2 replies are untagged/); assert.match(r.needs[2].text, /added 4/)
})

console.log(`${n} passed`)
