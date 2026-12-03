// Go-live tests for Gmail sending (Max 2026-12-02). Uses the real sender (lib/gmail-send.ts) and the real
// mailbox token from .env.local, with a real active template filled with a FICTIONAL business.
//   node scripts/gmail-preflight.mts <seed inbox>
// 1) initial -> mail-tester.com (score + SPF/DKIM/DMARC)   2) initial -> seed inbox   3) follow-up in that thread.
// Writes nothing to the database. Prints the mail-tester URL; read the score after ~1 minute.
import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { sendPlain, messageIdHeader } from '../lib/gmail-send.ts'
import { contentProblems } from '../lib/send-ramp-rules.ts'

// Optional 2nd arg: a campaign ("Shopify brands") to test that campaign's templates instead of the generic ones.
const seed = process.argv[2]
const campaign = process.argv[3] ?? null
if (!seed) { console.error('usage: node scripts/gmail-preflight.mts <seed inbox> [campaign]'); process.exit(2) }
const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => l.includes('=') && !l.startsWith('#'))
  .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')] }))
const tok = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ client_id: env.GMAIL_CLIENT_ID, client_secret: env.GMAIL_CLIENT_SECRET, refresh_token: env.GMAIL_REFRESH_TOKEN, grant_type: 'refresh_token' }) })).json()
if (!tok.access_token) { console.error('token refresh failed'); process.exit(1) }
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const pick = async (type: string) => {
  const q = sb.from('templates').select('type,variant,subject,body_html').eq('active', true).eq('is_plain_text', true).eq('type', type)
  const { data, error } = await (campaign ? q.eq('campaign', campaign) : q.is('campaign', null)).order('variant', { ascending: false }).limit(1)
  if (error || !data?.length) throw new Error(`no ${type} template: ${error?.message}`)
  return data[0]
}
const fill = (s: string) => s.replace(/\{\{contact_name\}\}/g, 'Greg').replace(/\{\{business_name\}\}/g, 'Hudson Roofing')
  .replace(/\{\{contact_greeting\}\}/g, ', Greg').replace(/\{\{pain_signal\}\}/g, 'quote requests that sit unanswered for days')
  .replace(/\{\{store_domain\}\}/g, 'hudsonroofing.shop')
  .replace(/\{\{finding\}\}/g, '14 of the 120 products on hudsonroofing.shop show as sold out right now, including "Ridge Vent Cap" and "Drip Edge, Black".')
const init = await pick('initial'), fu = await pick('followup1')
const [s1, b1, b2] = [fill(init.subject), fill(init.body_html), fill(fu.body_html)]
for (const [label, s, b] of [['initial', s1, b1], ['followup1', `Re: ${s1}`, b2]] as const) {
  const p = contentProblems(s, b)
  console.log(`content check ${label} v${label === 'initial' ? init.variant : fu.variant}: ${p.length ? 'FAIL ' + p.join(', ') : 'pass'}`)
  if (p.length) process.exit(1)
}
const mt = 'test-wxg' + Math.random().toString(36).slice(2, 9)
const a = await sendPlain(tok.access_token, { to: `${mt}@srv1.mail-tester.com`, subject: s1, body: b1 })
console.log(`1 sent to mail-tester (${a.id})  results: https://www.mail-tester.com/${mt}`)
const b = await sendPlain(tok.access_token, { to: seed, subject: s1, body: b1 })
console.log(`2 sent to seed inbox (${b.id}, thread ${b.threadId})`)
const mid = await messageIdHeader(tok.access_token, b.id)
const c = await sendPlain(tok.access_token, { to: seed, subject: `Re: ${s1}`, body: b2, threadId: b.threadId, inReplyTo: mid })
console.log(`3 follow-up sent (${c.id}, thread ${c.threadId}) -> ${c.threadId === b.threadId ? 'same thread: PASS' : 'DIFFERENT thread: FAIL'}; In-Reply-To ${mid ? 'set' : 'MISSING'}`)
