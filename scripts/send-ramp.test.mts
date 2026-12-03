// Table tests for lib/send-ramp-rules.ts and lib/gmail-send.ts buildRaw. Run: node scripts/send-ramp.test.mts
import assert from 'node:assert/strict'
import { capFor, pauseReason, shouldAdvance, contentProblems, COMPLAINT } from '../lib/send-ramp-rules.ts'
import { buildRaw } from '../lib/gmail-send.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const good = `Hi Greg,\n\nQuestion about Carlson Roofing.\n\nMax Wexley\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207\n\nIf this isn't relevant, reply "no" and you won't hear from me again.`

t('caps follow Max\'s ramp: 3-6, 6-9, 9-12, 12-15 (low end for the first 2 days of a stage)', () => {
  assert.deepEqual([1, 2, 3, 5].map((d) => capFor(1, d)), [3, 3, 6, 6])
  assert.deepEqual([capFor(2, 1), capFor(2, 3), capFor(3, 1), capFor(3, 4), capFor(4, 1), capFor(4, 9)], [6, 9, 9, 12, 12, 15])
  assert.equal(capFor(9, 9), 15) // never past stage 4
})

t('pause on any complaint, 2 bounces in a day, or 2 in the last 30 sends', () => {
  assert.equal(pauseReason({ bouncesToday: 0, bouncesLast30: 0, complaints: [] }), null)
  assert.equal(pauseReason({ bouncesToday: 1, bouncesLast30: 1, complaints: [] }), null)
  assert.match(pauseReason({ bouncesToday: 2, bouncesLast30: 2, complaints: [] })!, /2 bounces today/)
  assert.match(pauseReason({ bouncesToday: 0, bouncesLast30: 2, complaints: [] })!, /last 30/)
  assert.match(pauseReason({ bouncesToday: 0, bouncesLast30: 0, complaints: ['a@b.com'] })!, /complaint/)
})

t('step up only after 5 clean sending days; never past stage 4', () => {
  assert.equal(shouldAdvance(1, 4, 0, 0), false)
  assert.equal(shouldAdvance(1, 5, 0, 0), true)
  assert.equal(shouldAdvance(1, 5, 1, 0), true)
  assert.equal(shouldAdvance(1, 5, 2, 0), false)
  assert.equal(shouldAdvance(1, 9, 0, 1), false)
  assert.equal(shouldAdvance(4, 9, 0, 0), false)
})

t('complaint detector: catches complaints, ignores normal replies about the report', () => {
  for (const s of ['this is spam', 'How did you get my email?', 'stop emailing me', 'I reported you', 'unsolicited garbage'])
    assert.ok(COMPLAINT.test(s), s)
  for (const s of ['yes send me the report', 'send the report this week', 'can you report your findings?', 'No thanks', 'Sure, call me Tuesday', 'we already have a bookkeeper'])
    assert.ok(!COMPLAINT.test(s), s)
})

t('content check passes a real plain-text email and blocks every bad case', () => {
  assert.deepEqual(contentProblems('question about Carlson Roofing', good), [])
  assert.ok(contentProblems('x', good + '\nhttps://wexadvisory.com').some((p) => /link/.test(p)))
  assert.ok(contentProblems('x', good.replace('Greg', '{{contact_name}}')).some((p) => /token/.test(p)))
  assert.ok(contentProblems('x', '<p>' + good).some((p) => /HTML/.test(p)))
  assert.ok(contentProblems('x', good.replace('reply "no"', 'write back')).some((p) => /opt-out/.test(p)))
  assert.ok(contentProblems('x', good.replace('418 Broadway', '')).some((p) => /postal/.test(p)))
  assert.ok(contentProblems('Hi undefined', good).some((p) => /blank/.test(p)))
  assert.ok(contentProblems('', good).some((p) => /subject/.test(p)))
})

t('raw email is text/plain only, threaded when asked, and refuses header injection', () => {
  const dec = (r: string) => Buffer.from(r.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  const raw = dec(buildRaw({ to: 'a@b.com', subject: 'Re: idea', body: good, inReplyTo: '<x@mail.gmail.com>' }))
  assert.match(raw, /^From: Max Wexley <max@wexadvisory\.com>\r\n/)
  assert.match(raw, /Content-Type: text\/plain; charset=UTF-8/)
  assert.match(raw, /In-Reply-To: <x@mail\.gmail\.com>\r\nReferences: <x@mail\.gmail\.com>/)
  assert.ok(!/text\/html|List-Unsubscribe|<img/i.test(raw))
  assert.match(dec(buildRaw({ to: 'a@b.com', subject: 'Café idea', body: 'x' })), /Subject: =\?UTF-8\?B\?/)
  assert.throws(() => buildRaw({ to: 'a@b.com\r\nBcc: z@z.com', subject: 's', body: 'x' }))
  assert.throws(() => buildRaw({ to: 'a@x.com, b@y.com', subject: 's', body: 'x' }))
  assert.throws(() => buildRaw({ to: 'Greg <a@x.com>', subject: 's', body: 'x' }))
  assert.throws(() => buildRaw({ to: 'a@x.com', subject: 's\r\nBcc: z@z.com', body: 'x' }))
})

t('long non-ASCII subject is split into encoded words under 75 characters', () => {
  const dec = (r: string) => Buffer.from(r.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  const raw = dec(buildRaw({ to: 'a@b.com', subject: 'Café é '.repeat(15), body: 'x' }))
  const subj = raw.split('\r\n\r\n')[0].split('Subject: ')[1].split(/\r\n(?! )/)[0]
  const words = subj.split('\r\n ')
  assert.ok(words.length > 1)
  for (const w of words) assert.ok(w.length <= 75, `${w.length}`)
})

console.log(`${n} passed`)
