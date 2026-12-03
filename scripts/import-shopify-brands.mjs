// Adds Shopify brands to the cold-email queue under the "Shopify brands" campaign. Source-agnostic: any CSV with
// a header row containing business_name, contact_name, email, website (city, state optional).
//   node scripts/import-shopify-brands.mjs leads.csv          dry run: shows what would be added and why rows are dropped
//   node scripts/import-shopify-brands.mjs leads.csv --apply  writes to prod Supabase (.env.local)
// Drops: no first name, bad email, generic inbox (info@, hello@...), already in prospects (email or domain),
// suppressed domain, and stores without a public Shopify catalog (no finding possible).
import fs from 'node:fs'
import { createClient } from '@supabase/supabase-js'

const [file, flag] = process.argv.slice(2)
if (!file) { console.error('usage: node scripts/import-shopify-brands.mjs <csv> [--apply]'); process.exit(2) }
const apply = flag === '--apply'
const PROD = 'https://outreach-tool-inky.vercel.app'
const env = Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
  .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')] }))
const sb = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
const CAMPAIGN = 'Shopify brands'

function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') q = false; else cell += c }
    else if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += c
  }
  if (cell || row.length) { row.push(cell); rows.push(row) }
  const [head, ...body] = rows.filter((r) => r.some((x) => x.trim()))
  const keys = head.map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'))
  return body.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])))
}
const domainOf = (w) => { try { return new URL(/^https?:/i.test(w) ? w : `https://${w}`).hostname.replace(/^www\./, '').toLowerCase() } catch { return null } }
const GENERIC = /^(info|hello|hi|support|contact|help|sales|team|orders|care|customerservice|service|admin|wholesale|press|shop|store)@/i

const rows = parseCsv(fs.readFileSync(file, 'utf8').trimStart()) // trimStart also drops the BOM Excel adds
for (const k of ['business_name', 'contact_name', 'email', 'website']) if (!(k in (rows[0] ?? {}))) { console.error(`CSV is missing column ${k}`); process.exit(2) }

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
const seenEmail = new Set(existing.map((p) => p.email.toLowerCase()))
const seenDomain = new Set([...existing.map((p) => domainOf(p.website ?? '')).filter(Boolean), ...supp.map((s) => s.domain.toLowerCase())])

const add = [], dropped = []
for (const r of rows) {
  const email = r.email.toLowerCase(), domain = domainOf(r.website), first = r.contact_name.split(/\s+/)[0]
  const why = !first ? 'no contact name' : !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email) ? 'bad email' : GENERIC.test(email) ? 'generic inbox'
    : !domain ? 'bad website' : seenEmail.has(email) ? 'already a prospect (email)' : seenDomain.has(domain) ? 'already a prospect or suppressed (domain)' : null
  if (why) { dropped.push(`${r.business_name}: ${why}`); continue }
  const res = await fetch(`https://${domain}/products.json?limit=1`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) }).catch(() => null)
  const ok = res?.ok && Array.isArray((await res.json().catch(() => ({}))).products)
  if (!ok) { dropped.push(`${r.business_name}: no public Shopify catalog at ${domain}`); continue }
  seenEmail.add(email); seenDomain.add(domain)
  add.push({ business_name: r.business_name, contact_name: r.contact_name, email, website: `https://${domain}`, city: r.city || null, state: r.state || null,
    industry: 'E-commerce (Shopify)', campaign: CAMPAIGN, status: 'queued', fit_score: 80, enrichment_status: 'skipped', notes: `[import ${new Date().toISOString().slice(0, 10)}] ${file.split(/[\\/]/).pop()}` })
}
console.log(`${rows.length} rows: ${add.length} to add, ${dropped.length} dropped`)
for (const d of dropped) console.log('  drop', d)
for (const a of add) console.log('  add ', a.business_name, '|', a.contact_name, '|', a.email)
if (!apply) { console.log('dry run: nothing written. Re-run with --apply.'); process.exit(0) }
// Before the campaign routing is live, the old send code would mail these prospects a generic email. The routing
// ships with /api/catalog-findings, so that route returning its JSON means it is live. Middleware answers 401 for
// every path without the secret, so the probe must authenticate (a run only touches Shopify-campaign prospects).
const probe = await fetch(`${PROD}/api/catalog-findings`, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` }, signal: AbortSignal.timeout(60000) })
  .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) })).catch((e) => ({ status: `error ${e.message}`, body: null }))
if (probe.status !== 200 || typeof probe.body?.checked !== 'number') { console.error(`refusing --apply: the campaign code is not live in production (${PROD}/api/catalog-findings answered ${probe.status})`); process.exit(1) }
const { data: live, error: tErr } = await sb.from('templates').select('type').eq('campaign', CAMPAIGN).eq('active', true)
if (tErr || (live ?? []).length < 3) { console.error(`refusing --apply: campaign templates not active (${tErr?.message ?? `${(live ?? []).length} of 3 active`})`); process.exit(1) }
const { error } = await sb.from('prospects').insert(add)
if (error) { console.error('insert failed:', error.message); process.exit(1) }
console.log(`inserted ${add.length} into campaign "${CAMPAIGN}"`)
