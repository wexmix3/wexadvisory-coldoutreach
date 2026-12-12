// Adds small service firms to the cold-email queue under the "Hiring service firms" campaign (migration 036).
// Input: a JSON array built by hand from each firm's live job posting, one row per firm:
//   { business_name, short, contact_name, email, kind, title_at_firm, linkedin, finding, finding_data: { job_id, job_url, role, posted, duties } }
// `short` is the name the email uses; it is stored as business_name. `finding` must equal findingSentence(short, finding_data).
//   node scripts/import-hiring-firms.mjs batch.json          dry run: shows what would be added and why rows are dropped
//   node scripts/import-hiring-firms.mjs batch.json --apply  writes to prod Supabase (.env.local)
// Drops: no first name, bad or generic email, already a prospect (email or email domain), suppressed domain, a
// finding that does not match its data. finding_checked_at stays empty: /api/hiring-findings re-reads every posting
// before its first email may go (lib/campaign-routing.ts initialReady).
import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { findingSentence } from '../lib/job-posting.ts'

const [file, flag] = process.argv.slice(2)
if (!file) { console.error('usage: node scripts/import-hiring-firms.mjs <batch.json> [--apply]'); process.exit(2) }
const apply = flag === '--apply'
const PROD = 'https://outreach-tool-inky.vercel.app'
const CAMPAIGN = 'Hiring service firms'
const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
  .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')] }))
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const GENERIC = /^(info|hello|hi|support|contact|help|sales|team|office|admin|careers|jobs|hr|service|billing|reception)@/i
const FREEMAIL = /@(gmail|yahoo|hotmail|outlook|aol|icloud|me)\.com$/i
const domainOf = (w) => { try { return new URL(/^https?:/i.test(w) ? w : `https://${w}`).hostname.replace(/^www\./, '').toLowerCase() } catch { return null } }

const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
if (!Array.isArray(rows) || !rows.length) { console.error('batch must be a non-empty JSON array'); process.exit(2) }

// PostgREST returns at most 1,000 rows per request: page through, or dedupe silently misses businesses.
async function all(table, cols) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(cols).range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...data)
    if (data.length < 1000) return out
  }
}
const existing = await all('prospects', 'email, website')
const supp = await all('suppressed_domains', 'domain')
const seenEmail = new Set(existing.map((p) => (p.email ?? '').toLowerCase()))
const seenDomain = new Set([
  ...existing.map((p) => domainOf(p.website ?? '')).filter(Boolean),
  ...existing.map((p) => (p.email ?? '').split('@')[1]?.toLowerCase()).filter((d) => d && !FREEMAIL.test(`@${d}`)),
  ...supp.map((s) => s.domain.toLowerCase()),
])

const today = new Date().toISOString().slice(0, 10)
const add = [], dropped = []
for (const r of rows) {
  const email = String(r.email ?? '').trim().toLowerCase(), domain = email.split('@')[1], first = String(r.contact_name ?? '').trim().split(/\s+/)[0]
  const d = r.finding_data ?? {}
  let expected = null
  try { expected = findingSentence(r.short, d) } catch (e) { expected = `ERROR ${e.message}` }
  const why = !first ? 'no contact name' : !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email) ? 'bad email' : GENERIC.test(email) ? 'generic inbox'
    : FREEMAIL.test(email) ? 'personal email domain' : !d.job_id || !d.job_url || d.duties?.length !== 2 ? 'incomplete finding_data'
    : r.finding !== expected ? `finding does not match its data (expected: ${expected})`
    : seenEmail.has(email) ? 'already a prospect (email)' : seenDomain.has(domain) ? 'already a prospect or suppressed (domain)' : null
  if (why) { dropped.push(`${r.business_name}: ${why}`); continue }
  seenEmail.add(email); seenDomain.add(domain)
  add.push({
    business_name: r.short, contact_name: r.contact_name, email, website: `https://${domain}`,
    industry: `Service firm (${r.kind ?? 'other'})`, campaign: CAMPAIGN, status: 'queued', fit_score: 80, enrichment_status: 'skipped',
    finding: r.finding, finding_kind: 'job_posting', finding_data: d,
    notes: `[import ${today}] ${file.split(/[\\/]/).pop()} | ${r.business_name} | ${r.title_at_firm ?? ''} | ${r.linkedin ?? ''}`,
  })
}
console.log(`${rows.length} rows: ${add.length} to add, ${dropped.length} dropped`)
for (const x of dropped) console.log('  drop', x)
for (const a of add) console.log('  add ', a.business_name, '|', a.contact_name, '|', a.email)
if (!apply) { console.log('dry run: nothing written. Re-run with --apply.'); process.exit(0) }

// Without the campaign code live, nothing re-checks the postings and the first email never becomes ready, so refuse
// to load prospects until /api/hiring-findings answers in production. Middleware answers 401 without the secret.
// With no hiring prospects yet, the probe run reads an empty queue and writes nothing.
const probe = await fetch(`${PROD}/api/hiring-findings`, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` }, signal: AbortSignal.timeout(60000) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })).catch((e) => ({ status: `error ${e.message}`, body: null }))
if (probe.status !== 200 || typeof probe.body?.checked !== 'number') { console.error(`refusing --apply: the campaign code is not live in production (${PROD}/api/hiring-findings answered ${probe.status})`); process.exit(1) }
const { data: live, error: tErr } = await sb.from('templates').select('type').eq('campaign', CAMPAIGN).eq('active', true)
if (tErr || (live ?? []).length < 3) { console.error(`refusing --apply: campaign templates not active (${tErr?.message ?? `${(live ?? []).length} of 3 active`}). Run migration 036 Part B first.`); process.exit(1) }
const { error } = await sb.from('prospects').insert(add)
if (error) { console.error('insert failed:', error.message); process.exit(1) }
console.log(`inserted ${add.length} into campaign "${CAMPAIGN}"`)
