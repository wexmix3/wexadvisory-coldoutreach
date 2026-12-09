// Tests for lib/campaign-routing.ts and the Shopify templates in migration 031 (filled, then run through the
// real send content check). Run: node scripts/campaign-routing.test.mts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { templateFits, initialReady, orderInitial, sendingAllowed } from '../lib/campaign-routing.ts'
import { contentProblems } from '../lib/send-ramp-rules.ts'
import { catalogFinding, runFailed } from '../lib/catalog-finding.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const C = 'Shopify brands'
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString()

t('templates never cross between the generic pool and a campaign', () => {
  assert.equal(templateFits({ campaign: null }, { campaign: null }), true)
  assert.equal(templateFits({}, { campaign: undefined }), true)
  assert.equal(templateFits({ campaign: C }, { campaign: null }), false)
  assert.equal(templateFits({ campaign: null }, { campaign: C }), false)
  assert.equal(templateFits({ campaign: C }, { campaign: C }), true)
})

t('a campaign first email waits for a fresh finding; generic ones never wait', () => {
  assert.equal(initialReady({ campaign: null }), true)
  assert.equal(initialReady({ campaign: C }), false)
  assert.equal(initialReady({ campaign: C, finding: '  ', finding_checked_at: hoursAgo(1) }), false)
  assert.equal(initialReady({ campaign: C, finding: 'x', finding_checked_at: hoursAgo(2) }), true)
  assert.equal(initialReady({ campaign: C, finding: 'x', finding_checked_at: hoursAgo(30) }), false)
})

t('hand-sent campaign labels (SEO pitch, Money Report...) stay on the generic path', () => {
  for (const label of ['SEO pitch', 'Weekly Money Report', 'ChatGPT agent', 'Invoice chasing']) {
    assert.equal(initialReady({ campaign: label }), true, `${label} must not wait for a finding`)
    assert.equal(templateFits({ campaign: null }, { campaign: label }), true, `${label} gets generic templates`)
    assert.equal(templateFits({ campaign: C }, { campaign: label }), false)
  }
  assert.deepEqual(orderInitial([{ id: 1, campaign: 'SEO pitch' }, { id: 2, campaign: C }]).map((p) => p.id), [2, 1])
})

t('a template labelled with an unrouted campaign is never drawn', () => {
  assert.equal(templateFits({ campaign: 'SEO pitch' }, { campaign: 'SEO pitch' }), false)
  assert.equal(templateFits({ campaign: 'SEO pitch' }, { campaign: null }), false)
})

t('daily catalog run is reported failed when all or most stores errored', () => {
  assert.equal(runFailed({ checked: 0, errors: [] }), false) // empty queue
  assert.equal(runFailed({ checked: 0, errors: ['x'] }), true)
  assert.equal(runFailed({ checked: 1, errors: ['a', 'b', 'c'] }), true)
  assert.equal(runFailed({ checked: 20, errors: ['a', 'b', 'c'] }), false)
  assert.equal(runFailed({ checked: 5, errors: ['a'] }), false)
})

t('campaign prospects take the first slots, order otherwise kept', () => {
  const ps = [{ id: 1, campaign: null }, { id: 2, campaign: C }, { id: 3, campaign: null }, { id: 4, campaign: C }]
  assert.deepEqual(orderInitial(ps).map((p) => p.id), [2, 4, 1, 3])
})

t('generic sequence is off: only routed-campaign prospects get any automated email (Max 2026-12-05)', () => {
  assert.equal(sendingAllowed({ campaign: C }), true)
  for (const c of [null, undefined, 'SEO pitch', 'Weekly Money Report']) assert.equal(sendingAllowed({ campaign: c }), false, String(c))
})

// Pull the live campaign templates out of the migrations (later files replace earlier variants of the same type:
// 034 replaced follow-up 1) and fill them like lib/tokens.ts does.
const LIVE = ['032_shopify_v21_standard.sql', '034_shopify_followup1_v22.sql']
const byType = new Map<string, { type: string; subject: string; body: string }>()
for (const f of LIVE) {
  const sql = fs.readFileSync(new URL(`../migrations/${f}`, import.meta.url), 'utf8')
  for (const m of sql.matchAll(/\('(initial|followup1|followup2)', \d+, 'Shopify brands', true, false,\s*'([^']*)',\s*E'((?:[^']|'')*)'\)/g))
    byType.set(m[1], { type: m[1], subject: m[2], body: m[3].replace(/''/g, "'").replace(/\\n/g, '\n') })
}
const rows = ['initial', 'followup1', 'followup2'].map((t) => byType.get(t)!).filter(Boolean)

t('follow-up 1 makes no claim we cannot see (Max "yes FU1" 2026-12-09: no "variants", no "ran low")', () => {
  const fu1 = byType.get('followup1')!.body
  assert.doesNotMatch(fu1, /variants|ran low|running low/i)
  assert.match(fu1, /what sold out, product by product/)
})

t('migration holds exactly one initial and two follow-ups for the campaign', () => {
  assert.deepEqual(rows.map((r) => r.type), ['initial', 'followup1', 'followup2'])
})

const { products } = JSON.parse(fs.readFileSync(new URL('./fixtures/catalog/chunks.shop.json', import.meta.url), 'utf8'))
const finding = catalogFinding('chunks.shop', products)!.sentence
const fill = (s: string) => s.replace(/\{\{contact_name\}\}/g, 'Dana').replace(/\{\{business_name\}\}/g, 'Chunks')
  .replace(/\{\{store_domain\}\}/g, 'chunks.shop').replace(/\{\{finding\}\}/g, finding)

t('every campaign email passes the real send content check once filled', () => {
  for (const r of rows) {
    const subject = r.type === 'initial' ? fill(r.subject) : `Re: ${fill(r.subject)}`
    assert.deepEqual(contentProblems(subject, fill(r.body)), [], `${r.type} failed the content check`)
  }
})

t('an unfilled finding is blocked by the content check, never sent with a hole', () => {
  const r = rows[0]
  const noFinding = r.body.replace(/\{\{contact_name\}\}/g, 'Dana').replace(/\{\{business_name\}\}/g, 'Chunks').replace(/\{\{store_domain\}\}/g, 'chunks.shop')
  assert.ok(contentProblems('x', noFinding).includes('an unfilled {{token}}'))
})

t('signature says New York City; the postal address stays in the footer (CAN-SPAM)', () => {
  for (const r of rows) {
    assert.match(r.body, /\nFounder, Wex Advisory\nNew York City, NY\n/)
    assert.match(r.body, /reply "no"[^\n]*\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207$/i)
  }
})

t('every email names the same offer: a sample morning email', () => {
  for (const r of rows) assert.match(r.body, /morning email/, `${r.type} must name the offer`)
})

t('the content gate blocks the old failure modes', () => {
  const ok = fill(rows[0].body)
  assert.ok(contentProblems('x', ok.replace('Some of that', 'My guess is that some of that')).some((p) => /banned/.test(p)))
  assert.ok(contentProblems('x', ok.replace('Some of that', 'Something quicker first, though: some of that')).some((p) => /banned/.test(p)))
  assert.ok(contentProblems('x', ok.replace('Your ', 'Your the the ')).some((p) => /grammar/.test(p)))
  assert.ok(contentProblems('x', ok.replace('They run', 'They run it daily. '.repeat(20) + 'They run')).some((p) => /words/.test(p)))
})

t('copy never names a client and makes no invented numbers', () => {
  for (const r of rows) {
    assert.doesNotMatch(r.body + r.subject, /\b(RECO|25N|Green Generation|PerformX)\b/i)
    // Only digits allowed: phone, postal address. Any figure about results would be a claim.
    const digits = r.body.replace(/\(224\) 247-1940|418 Broadway|12207/g, '').match(/\d/g)
    assert.equal(digits, null, `${r.type} contains a number`)
  }
})

console.log(`${n} tests passed`)
