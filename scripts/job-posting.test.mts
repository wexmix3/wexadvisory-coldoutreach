// Tests for lib/job-posting.ts, the "Hiring service firms" routing and the v23 templates in migration 036 (filled,
// then run through the real send content check). Run: node scripts/job-posting.test.mts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parsePosting, postingProblem, findingSentence } from '../lib/job-posting.ts'
import { templateFits, initialReady, sendingAllowed, HIRING_CAMPAIGN, SHOPIFY_CAMPAIGN } from '../lib/campaign-routing.ts'
import { contentProblems } from '../lib/send-ramp-rules.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const H = HIRING_CAMPAIGN

// Shaped like LinkedIn's public job page (jobs-guest/jobs/api/jobPosting/<id>), trimmed.
const page = (desc: string, closed = false) => `<section><h2 class="top-card-layout__title font-sans text-lg topcard__title">Office Manager</h2>
${closed ? '<figure class="closed-job"><figcaption class="closed-job__flavor--closed">No longer accepting applications</figcaption></figure>' : ''}
<div class="show-more-less-html__markup show-more-less-html__markup--clamp-after-5"><p>We&#39;re a small firm.</p><ul>${desc}</ul></div></section>`
const OPEN = page('<li>Perform bank &amp; credit card reconciliations.</li><li>Prepare financial reports for management</li>')
const data = { job_id: '4500000001', job_url: 'https://www.linkedin.com/jobs/view/x-4500000001', role: 'office manager', posted: '2026-12-09',
  duties: ['bank & credit card reconciliations', 'prepare financial reports for management'] }

t('reads title, description and open state from the public job page', () => {
  const p = parsePosting(OPEN)!
  assert.equal(p.title, 'Office Manager')
  assert.equal(p.closed, false)
  assert.match(p.description, /We're a small firm\./)
  assert.match(p.description, /Perform bank & credit card reconciliations\.\nPrepare financial reports/)
})

t('a page with no job on it is not a posting', () => {
  assert.equal(parsePosting('<html><body>Sign in</body></html>'), null)
  assert.equal(postingProblem(null, data), 'posting not found')
})

t('an open posting that still lists both quoted duties can be quoted', () => {
  assert.equal(postingProblem(parsePosting(OPEN), data), null)
})

t('quotes match across case, spacing and punctuation, but every word must be there', () => {
  assert.equal(postingProblem(parsePosting(OPEN), { ...data, duties: ['BANK and credit card   reconciliations', 'prepare financial reports'] }), 'posting no longer lists: BANK and credit card   reconciliations')
  assert.equal(postingProblem(parsePosting(OPEN), { ...data, duties: ['Bank & Credit-Card reconciliations.', 'financial reports for management'] }), null)
})

t('a closed posting, a dropped duty or a finding with no duties is never quoted', () => {
  assert.match(postingProblem(parsePosting(page('<li>Perform bank &amp; credit card reconciliations.</li><li>Prepare financial reports for management</li>', true)), data)!, /closed/)
  assert.equal(postingProblem(parsePosting(page('<li>Perform bank &amp; credit card reconciliations.</li>')), data), 'posting no longer lists: prepare financial reports for management')
  assert.match(postingProblem(parsePosting(OPEN), { ...data, duties: [] })!, /no duties/)
})

t('finding sentence quotes the two duties and dates the posting', () => {
  assert.equal(findingSentence('Okler Roofing', data),
    'Saw Okler Roofing is hiring an office manager (posted Dec 9). The posting lists "bank & credit card reconciliations" and "prepare financial reports for management".')
  assert.match(findingSentence('X', { ...data, role: 'bookkeeper' }), /hiring a bookkeeper/)
  assert.throws(() => findingSentence('X', { ...data, posted: 'Dec 9' }), /bad posted date/)
  assert.throws(() => findingSentence('X', { ...data, duties: ['one'] }), /exactly two/)
})

t('hiring prospects get only hiring templates, may send, and wait for a fresh posting check', () => {
  assert.equal(templateFits({ campaign: H }, { campaign: H }), true)
  assert.equal(templateFits({ campaign: SHOPIFY_CAMPAIGN }, { campaign: H }), false)
  assert.equal(templateFits({ campaign: H }, { campaign: SHOPIFY_CAMPAIGN }), false)
  assert.equal(templateFits({ campaign: null }, { campaign: H }), false)
  assert.equal(sendingAllowed({ campaign: H }), true)
  assert.equal(initialReady({ campaign: H, finding: 'x' }), false)
  assert.equal(initialReady({ campaign: H, finding: 'x', finding_checked_at: new Date(Date.now() - 2 * 3600_000).toISOString() }), true)
  assert.equal(initialReady({ campaign: H, finding: 'x', finding_checked_at: new Date(Date.now() - 30 * 3600_000).toISOString() }), false)
})

const sql = fs.readFileSync(new URL('../migrations/036_hiring_service_firms.sql', import.meta.url), 'utf8')
const rows = [...sql.matchAll(/\('(initial|followup1|followup2)', 23, 'Hiring service firms', true, false,\s*'([^']*)',\s*E'((?:[^']|'')*)'\)/g)]
  .map((m) => ({ type: m[1], subject: m[2], body: m[3].replace(/''/g, "'").replace(/\\n/g, '\n') }))
const finding = findingSentence('Jardim Meisner', { role: 'legal administrative assistant', posted: '2026-12-03',
  duties: ['manages client digital and paper files', 'litigation case management'] }) // a long real one
const fill = (s: string) => s.replace(/\{\{contact_name\}\}/g, 'Frank').replace(/\{\{business_name\}\}/g, 'Jardim Meisner').replace(/\{\{finding\}\}/g, finding)

t('migration 036 holds one initial and two follow-ups, all inserted inactive', () => {
  assert.deepEqual(rows.map((r) => r.type), ['initial', 'followup1', 'followup2'])
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ''), /update templates set active = true/)
})

t('every hiring email passes the real send content check once filled', () => {
  for (const r of rows) {
    const subject = r.type === 'initial' ? fill(r.subject) : `Re: ${fill(r.subject)}`
    assert.deepEqual(contentProblems(subject, fill(r.body)), [], `${r.type} failed the content check`)
  }
})

t('an unfilled finding is blocked by the content check', () => {
  const noFinding = rows[0].body.replace(/\{\{contact_name\}\}/g, 'Frank').replace(/\{\{business_name\}\}/g, 'Jardim Meisner')
  assert.ok(contentProblems('x', noFinding).includes('an unfilled {{token}}'))
})

t('one offer, named the same way in every email: one free tool, and the first email makes one ask', () => {
  assert.match(rows[0].body, /build a tool for \{\{business_name\}\}[^?]*free, in 7 days\?/)
  assert.match(rows[1].body, /one tool for \{\{business_name\}\}[^.]*free, in 7 days/)
  assert.match(rows[2].body, /free tool for \{\{business_name\}\}/)
  assert.equal((rows[0].body.match(/Reply "yes"/g) ?? []).length, 1)
  assert.match(rows[0].body, /I'm doing this for three firms this month\./) // Max 2026-12-11: "with three firms line"
})

t('copy never names a client and makes no figure beyond the offer itself', () => {
  for (const r of rows) {
    assert.doesNotMatch(r.body + r.subject, /\b(RECO|25N|Green Generation|PerformX|Yardi)\b/i)
    // Allowed digits: phone, postal address, and the "7 days" in the offer. Anything else would be a claim.
    const digits = r.body.replace(/\(224\) 247-1940|418 Broadway|12207|7 days/g, '').match(/\d/g)
    assert.equal(digits, null, `${r.type} contains a number`)
  }
})

t('subject is short and lowercase; signature and footer match the Shopify campaign', () => {
  for (const r of rows) {
    assert.equal(r.subject, r.subject.toLowerCase())
    assert.ok(r.subject.split(' ').length <= 5)
    assert.match(r.body, /\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory\.com \| \(224\) 247-1940\n/)
    assert.match(r.body, /reply "no"[^\n]*\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207$/i)
  }
})

console.log(`${n} tests passed`)
