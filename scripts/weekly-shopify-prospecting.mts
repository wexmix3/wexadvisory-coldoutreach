// Weekly Shopify prospecting for the "Shopify brands" cold-email campaign (Max, 2026-12-06: "WE NEED MORE PROSPECTS",
// then "go"). Runs in GitHub Actions (.github/workflows/weekly-shopify-prospecting.yml), Saturdays, so new founders are
// queued before Monday's send. No hands from Max: it searches, checks, finds the email, imports, and emails a summary.
//
//   node --no-warnings scripts/weekly-shopify-prospecting.mts            full run (spends free Hunter / Firecrawl credits)
//   node --no-warnings scripts/weekly-shopify-prospecting.mts --dry      search + checks only: no lookups, no inserts, no email
//   flags: --target N (founders to add, default 20)  --max-searches N (default 24)
//
// Pipeline per founder: Apollo people/search (free, via Firecrawl) -> guess the store domain -> confirm it is that
// brand's Shopify store -> catalog checks (right category, own brand not a reseller, in season, a clean stock finding
// that quotes a core product) -> email: Hunter domain-search first (free plan), Firecrawl people/match second (30 credits,
// never below CREDIT_FLOOR so competitor-analysis keeps its credits) -> insert as queued with the finding attached.
//
// THE REPO IS PUBLIC: Actions logs are public. Never print a name, email or domain; counts and keywords only.
// Founder details go only into the summary email to Max.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient } from '@supabase/supabase-js'
import Anthropic from '@anthropic-ai/sdk'
import { jsonSchemaOutputFormat } from '@anthropic-ai/sdk/helpers/json-schema'
import { catalogFinding, type CatalogProduct } from '../lib/catalog-finding.ts'
import { VERTICALS, VERTICAL_NAMES, industryFor, isCore, offSeason, ownBrandShare, verticalShare, type Vertical } from '../lib/shopify-verticals.ts'
import { contentProblems } from '../lib/send-ramp-rules.ts'
import { shortBusinessName } from '../lib/business-name.ts'
import { renderReportHtml, renderReportText, type Need, type Report, type Section } from '../lib/report-email.ts'

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const num = (flag: string, d: number) => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) || d : d }
const TARGET = num('--target', 20)
const MAX_SEARCHES = num('--max-searches', 24)
const CREDIT_FLOOR = 430 // Firecrawl: keep 400 for competitor-analysis + one reveal
const MAX_REVEALS = 20 // Firecrawl reveals per run (30 credits each)
const HUNTER_FLOOR = 3
const MAX_PAGE = 5
const CAMPAIGN = 'Shopify brands'
const TO = 'max@wexadvisory.com'

// Env: GitHub secrets in Actions, .env.local for a local run.
const fileEnv: Record<string, string> = fs.existsSync('.env.local')
  ? Object.fromEntries(fs.readFileSync('.env.local', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '').trim()] }))
  : {}
const env = (k: string) => { const v = process.env[k] || fileEnv[k]; if (!v) throw new Error(`missing env ${k}`); return v }
const FIRECRAWL = env('FIRECRAWL_API_KEY'), HUNTER = env('HUNTER_API_KEY')
const sb = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const UA = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
const today = new Date().toISOString().slice(0, 10)
const month = new Date().getUTCMonth() + 1

// ---- shared with scripts/prospect-shopify-batch.mts (proven 2026-12-04/06) ----
const RECO_CONFLICT = /\b(recovery|massage|percussion|compression|sauna|cold plunge|ice bath|cupping|cryo)\b/i // never compete with RECO
const GENERIC = new Set(['inc', 'llc', 'co', 'company', 'corp', 'the', 'and', 'brand', 'brands', 'group', 'usa', 'us', 'official', 'shop', 'store'])
const tokens = (s: string) => s.toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter(Boolean)
function domainGuesses(org: string): string[] {
  const t = tokens(org).filter((w) => !GENERIC.has(w))
  if (!t.length) return []
  const full = t.join(''), dashed = t.join('-'), first = t[0], firstTwo = t.slice(0, 2).join('')
  const bases = [...new Set([full, dashed, firstTwo, first].filter((b) => b.length >= 3))]
  const out: string[] = []
  for (const b of bases) for (const tld of ['com', 'co', 'shop']) out.push(`${b}.${tld}`)
  for (const b of bases.slice(0, 2)) out.push(`shop${b}.com`, `${b}usa.com`, `wear${b}.com`)
  return [...new Set(out)]
}
async function getJson(url: string, ms = 8000): Promise<unknown> {
  try { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms), redirect: 'follow' }); return r.ok ? await r.json() : null } catch { return null }
}
async function confirmStore(org: string, domain: string): Promise<string | null> {
  const meta = (await getJson(`https://${domain}/meta.json`)) as { name?: string; myshopify_domain?: string } | null
  if (!meta?.name || !meta.myshopify_domain) return null
  const want = tokens(org).filter((w) => !GENERIC.has(w) && w.length >= 4 && !['activewear', 'apparel', 'athletics', 'nutrition', 'fitness', 'wear'].includes(w))
  const have = tokens(meta.name).join(' ') + ' ' + domain.replace(/\W/g, '')
  return want.length && want.some((w) => have.includes(w)) ? meta.name : null
}
async function catalog(domain: string): Promise<CatalogProduct[] | null> {
  const products: CatalogProduct[] = []
  for (let page = 1; page <= 7; page++) {
    const b = (await getJson(`https://${domain}/products.json?limit=250&page=${page}`, 12000)) as { products?: CatalogProduct[] } | null
    if (!b || !Array.isArray(b.products)) return page === 1 ? null : products
    products.push(...b.products)
    if (b.products.length < 250) break
  }
  return products
}

// ---- Firecrawl (Apollo) ----
async function alexandria(op: object): Promise<any> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await fetch('https://api.firecrawl.dev/v2/scrape', { method: 'POST', headers: { Authorization: `Bearer ${FIRECRAWL}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ alexandria: [op] }) })
    const j = await r.json().catch(() => null) as any
    const a = j?.data?.alexandria?.[0]
    if (r.status === 429 && attempt === 1) { await sleep(20000); continue }
    if (!a || a.error || !j?.success) throw new Error(`firecrawl ${(op as any).capability}: HTTP ${r.status} ${JSON.stringify(a?.error ?? j?.error ?? '').slice(0, 120)}`)
    return a.data
  }
}
const firecrawlCredits = async (): Promise<number> =>
  ((await (await fetch('https://api.firecrawl.dev/v2/team/credit-usage', { headers: { Authorization: `Bearer ${FIRECRAWL}` } })).json()) as any).data?.remainingCredits ?? 0
const searchPeople = async (q: string, page: number): Promise<any[]> =>
  (await alexandria({ provider: 'apollo', capability: 'people/search', options: { q_keywords: q, person_titles: ['founder', 'co-founder', 'owner', 'ceo'], person_locations: ['United States'], per_page: 100, page } }))?.people ?? []

// ---- Hunter (free plan: 50 credits a month, 1 per domain search) ----
async function hunterRemaining(): Promise<number> {
  const j = (await (await fetch(`https://api.hunter.io/v2/account?api_key=${HUNTER}`)).json()) as any
  return j?.data?.requests?.searches?.remaining ?? 0
}
async function hunterFounder(domain: string, firstName: string): Promise<{ email: string; name: string; title: string } | null> {
  const j = (await (await fetch(`https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(domain)}&type=personal&limit=10&api_key=${HUNTER}`)).json()) as any
  if (j?.errors) throw new Error(`hunter: ${JSON.stringify(j.errors).slice(0, 120)}`)
  const hit = (j?.data?.emails ?? []).find((e: any) => e.first_name && e.first_name.toLowerCase() === firstName.toLowerCase()
    && String(e.value).toLowerCase().endsWith(`@${domain}`) && (e.verification?.status === 'valid' || (e.confidence ?? 0) >= 90))
  return hit ? { email: String(hit.value).toLowerCase(), name: `${hit.first_name} ${hit.last_name ?? ''}`.trim(), title: hit.position ?? '' } : null
}

// ---- Supabase ----
async function all<T>(table: string, cols: string): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from(table).select(cols).range(from, from + 999)
    if (error) throw new Error(`${table}: ${error.message}`)
    out.push(...(data as T[]))
    if ((data ?? []).length < 1000) return out
  }
}
const domainOf = (w: string | null) => { try { return new URL(/^https?:/i.test(w ?? '') ? w! : `https://${w}`).hostname.replace(/^www\./, '').toLowerCase() } catch { return null } }
const GENERIC_INBOX = /^(info|hello|hi|support|contact|help|sales|team|orders|care|customerservice|service|admin|wholesale|press|shop|store)@/i

// The name the email uses ("for {{business_name}}"). Apollo's company name is usually the human one ("Proven Skincare"
// where the store says "provenskincare"); marks and legal suffixes go. Null when neither reads like a name.
function brandName(org: string, storeName: string): string | null {
  const clean = (s: string) => s.replace(/[™®©]/g, '').replace(/,?\s+(inc\.?|llc|l\.l\.c\.?|co\.|corp\.?|ltd\.?)$/i, '').replace(/\s+/g, ' ').trim()
  for (const c of [clean(org), clean(storeName)]) {
    if (c.length >= 2 && c.length <= 40 && /[a-z]/.test(c) && /\s|[A-Z]/.test(c) && !/[#|@]/.test(c)) return c
  }
  const caps = clean(org) // all-caps brand styling (LOHLA SPORT) is fine; a bare lowercase run-together handle is not
  return /^[A-Z0-9 '&.-]{2,40}$/.test(caps) ? caps : null
}

// ---- Final review (Claude Haiku, structured verdict). Pass only on an explicit yes; any error is a no. ----
const claude = new Anthropic({ apiKey: env('ANTHROPIC_API_KEY') })
const Verdict = { type: 'object', properties: { pass: { type: 'boolean' }, reason: { type: 'string' } }, required: ['pass', 'reason'], additionalProperties: false } as const
const judgeRejects: string[] = []
let judgeCalls = 0
// Store checks run ~100 at a time; reviews go one at a time so a burst of calls can't trip rate limits (which would
// turn every candidate into a "no" - seen in the 12-07 dry run, 15 of 15 rejected).
let judgeQueue: Promise<unknown> = Promise.resolve()
const oneAtATime = <T,>(fn: () => Promise<T>): Promise<T> => { const run = judgeQueue.then(fn, fn); judgeQueue = run.catch(() => {}); return run }
// The stock numbers are computed in code from the live catalog; the review only judges what code can't.
// (12-07 dry run: a prompt that let Haiku "verify" counts from a stock-less sample rejected 8 of 10 good candidates.)
async function judge(brand: string, vertical: Vertical, opener: string, quoted: string, products: CatalogProduct[]): Promise<{ pass: boolean; reason: string }> {
  judgeCalls++
  // Quoted product first, so the review always sees it (12-07: 3 rejections were "not in the list" from a first-30 sample).
  const head = quoted.split(/\s+in\s+/)[0].toLowerCase()
  const ordered = [...products.filter((p) => p.title.toLowerCase().includes(head)), ...products.filter((p) => !p.title.toLowerCase().includes(head))]
  const sample = ordered.slice(0, 30).map((p) => `${p.title}${p.product_type ? ` (${p.product_type})` : ''}`).join('\n')
  try {
    const msg = await claude.messages.parse({
      model: 'claude-haiku-5-5',
      max_tokens: 1024,
      output_config: { effort: 'low', format: jsonSchemaOutputFormat(Verdict) },
      messages: [{ role: 'user', content:
        `A cold email to the founder of "${brand}" will open with this sentence:\n\n"${opener}"\n\n` +
        `The stock facts in it were checked against the store's live catalog; take them as true. The quoted product is "${quoted}".\n\n` +
        `Products from the store:\n${sample}\n\n` +
        `Pass only if all three hold: (1) this is a ${vertical} brand selling its own products; (2) "${quoted}" is one of its main products, ` +
        `not merch, a sample, a bundle, or a limited or seasonal run it would sell out of on purpose; (3) the sentence reads naturally to a native English speaker. ` +
        `Reason: one short sentence.` }],
    })
    if (msg.stop_reason === 'refusal' || !msg.parsed_output) return { pass: false, reason: `no verdict (${msg.stop_reason})` }
    return msg.parsed_output as { pass: boolean; reason: string }
  } catch (e) {
    return { pass: false, reason: `review call failed: ${(e as Error).message.slice(0, 60)}` }
  }
}

// The approved first email, filled the way lib/tokens.ts fills it, then the same content check send-scheduled runs.
// The greeting name is excluded from the word count, so a placeholder first name is exact enough.
let initialTemplate: { subject: string; body_html: string } | null = null
function firstEmailProblems(brand: string, domain: string, finding: string): string[] {
  const fill = (s: string) => s.replace(/\{\{finding\}\}/g, finding).replace(/\{\{store_domain\}\}/g, domain)
    .replace(/\{\{business_name\}\}/g, shortBusinessName(brand)).replace(/\{\{contact_name\}\}/g, 'Alex')
  return contentProblems(fill(initialTemplate!.subject), fill(initialTemplate!.body_html))
}

type Pair = { vertical: Vertical; keyword: string; page: number }
type Added = { brand: string; name: string; email: string; vertical: Vertical; keyword: string; opener: string; via: 'hunter' | 'firecrawl' }

async function main() {
  // Preflight: never import into a campaign whose emails are not live.
  const { data: live, error: tErr } = await sb.from('templates').select('type, subject, body_html').eq('campaign', CAMPAIGN).eq('active', true)
  if (tErr) throw new Error(`templates: ${tErr.message}`)
  if ((live ?? []).length < 3) throw new Error(`campaign templates not active (${(live ?? []).length} of 3); refusing to import`)
  initialTemplate = (live ?? []).find((t) => t.type === 'initial') ?? null
  if (!initialTemplate) throw new Error('no active initial template for the campaign')

  const prospects = await all<{ email: string; website: string | null }>('prospects', 'email, website')
  const supp = await all<{ domain: string }>('suppressed_domains', 'domain')
  const seenEmail = new Set(prospects.map((p) => p.email.toLowerCase()))
  const seenDomain = new Set([...prospects.map((p) => domainOf(p.website)).filter(Boolean) as string[], ...supp.map((s) => s.domain.toLowerCase())])

  // Next page for each keyword; a keyword whose last page found no candidate (or ran out of people) is retired.
  const log = await all<{ vertical: string; keyword: string; page: number; founders: number; candidates: number; imported: number }>('prospect_search_log', 'vertical, keyword, page, founders, candidates, imported')
  const byKw = new Map<string, typeof log>()
  for (const r of log) byKw.set(r.keyword, [...(byKw.get(r.keyword) ?? []), r])
  const next: Record<Vertical, (Pair & { yield: number })[]> = Object.fromEntries(VERTICAL_NAMES.map((v) => [v, []])) as any
  for (const v of VERTICAL_NAMES) for (const keyword of VERTICALS[v].keywords) {
    const rows = (byKw.get(keyword) ?? []).sort((a, b) => a.page - b.page)
    const last = rows[rows.length - 1]
    if (last && (last.candidates === 0 || last.founders < 100 || last.page >= MAX_PAGE)) continue
    const yieldSoFar = rows.reduce((s, r) => s + r.candidates, 0) / Math.max(1, rows.length)
    next[v].push({ vertical: v, keyword, page: (last?.page ?? 0) + 1, yield: rows.length ? yieldSoFar : 1 })
  }
  for (const v of VERTICAL_NAMES) next[v].sort((a, b) => b.yield - a.yield)
  const queue: Pair[] = []
  for (let i = 0; queue.length < MAX_SEARCHES; i++) { // round-robin, best-yield keyword first within each category
    let any = false
    for (const v of VERTICAL_NAMES) { const p = next[v][i]; if (p) { queue.push(p); any = true } }
    if (!any) break
  }
  queue.length = Math.min(queue.length, MAX_SEARCHES)

  let hunterLeft = await hunterRemaining()
  const creditsStart = await firecrawlCredits()
  let reveals = 0, searches = 0, searchErrors = 0
  const reasons: Record<string, number> = {}
  const no = (r: string) => { reasons[r] = (reasons[r] ?? 0) + 1 }
  const added: Added[] = []
  const seenOrg = new Set<string>()
  console.log(`start: ${queue.length} searches queued, target ${TARGET}, hunter ${hunterLeft}, firecrawl ${creditsStart}${dry ? ' (dry run)' : ''}`)

  for (const pair of queue) {
    if (added.length >= TARGET) break
    if (searches) await sleep(7000) // Firecrawl free plan: about 10 requests a minute
    searches++
    let people: any[]
    try { people = await searchPeople(pair.keyword, pair.page) } catch (e) { searchErrors++; console.log(`search failed (${pair.keyword} p${pair.page}): ${(e as Error).message.slice(0, 100)}`); continue }

    const byOrg = new Map<string, any>()
    for (const p of people) {
      const org = p.organization?.name as string | undefined
      if (!p.has_email || !org || seenOrg.has(org.toLowerCase()) || byOrg.has(org)) continue
      byOrg.set(org, p)
    }
    type Cand = { org: string; person: any; domain: string; storeName: string; opener: string; finding: ReturnType<typeof catalogFinding> }
    const cands: Cand[] = []
    await Promise.all([...byOrg.entries()].map(async ([org, person]) => {
      seenOrg.add(org.toLowerCase())
      if (RECO_CONFLICT.test(org)) return no('competes with RECO')
      let domain: string | null = null, storeName: string | null = null
      for (const d of domainGuesses(org)) { const n = await confirmStore(org, d); if (n) { domain = d; storeName = n; break } }
      if (!domain || !storeName) return no('no Shopify store found')
      if (seenDomain.has(domain)) return no('already a prospect')
      const products = await catalog(domain)
      if (!products) return no('no public catalog')
      if (products.length > 1500) return no('catalog too big')
      if (offSeason(products, month)) return no('out of season')
      if (verticalShare(products, pair.vertical) < 0.5) return no('store sells something else') // GAT Sport: mostly supplements, found under "sport"
      if (ownBrandShare(products as any, storeName, domain) < 0.5) return no('reseller')
      const f = catalogFinding(domain, products, { isCore: isCore(pair.vertical) })
      if (!f) return no('no clean stock finding')
      const brand = brandName(org, storeName)
      if (!brand) return no('brand name would read badly')
      // "Your Sunflower is sold out" (a candle scent): for home goods the name itself must say what the product is.
      if (pair.vertical === 'home' && !VERTICALS.home.core.test(f.data.examples[0])) return no("product name doesn't say what it is")
      // Build the real first email and run the real send check now, before any lookup credit is spent: a founder whose
      // email the gate would block still takes a daily send slot (Sol Sister Sport, 91 words, 12-07).
      const problems = firstEmailProblems(brand, domain, f.sentence)
      if (problems.length) return no(`fails the send check (${problems[0]})`)
      // Last check, same as the human review on 12-06: would the founder take this opener seriously? Default no.
      const verdict = await oneAtATime(() => judge(brand, pair.vertical, f.sentence, f.data.examples[0], products))
      if (!verdict.pass) { judgeRejects.push(verdict.reason); return no('rejected at final review') }
      cands.push({ org, person, domain, storeName: brand, opener: f.sentence, finding: f })
    }))

    let imported = 0
    for (const c of cands) {
      if (added.length >= TARGET) break
      if (dry) { added.push({ brand: c.storeName, name: '(dry run)', email: '', vertical: pair.vertical, keyword: pair.keyword, opener: c.opener, via: 'hunter' }); continue }
      let found: { email: string; name: string; title: string } | null = null, via: Added['via'] = 'hunter'
      const first = String(c.person.first_name ?? '').trim()
      if (first && hunterLeft > HUNTER_FLOOR) {
        try { found = await hunterFounder(c.domain, first) } catch (e) { console.log(`hunter error: ${(e as Error).message.slice(0, 80)}`) }
        hunterLeft--
      }
      if (!found && reveals < MAX_REVEALS && (await firecrawlCredits()) - 30 >= CREDIT_FLOOR) {
        via = 'firecrawl'; reveals++
        try {
          const d = await alexandria({ provider: 'apollo', capability: 'people/match', options: { id: c.person.id } })
          const p = d?.person ?? d ?? {}
          const email = String(p.email ?? '').toLowerCase()
          if (email && email.endsWith(`@${c.domain}`) && p.email_status === 'verified') found = { email, name: `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim(), title: p.title ?? '' }
          else no(email ? 'email not on the store domain or not verified' : 'no email from reveal')
        } catch (e) { no('reveal failed'); console.log(`reveal error: ${(e as Error).message.slice(0, 80)}`) }
        await sleep(7000)
      }
      if (!found) { if (!(hunterLeft > HUNTER_FLOOR) && reveals >= MAX_REVEALS) no('out of lookup credits'); else no('no founder email found'); continue }
      if (GENERIC_INBOX.test(found.email) || seenEmail.has(found.email) || !found.name.split(/\s+/)[0]) { no('generic inbox or duplicate'); continue }
      const f = c.finding!
      const { error } = await sb.from('prospects').insert({
        business_name: c.storeName.trim(), contact_name: found.name, email: found.email, website: `https://${c.domain}`,
        industry: industryFor(pair.vertical), campaign: CAMPAIGN, status: 'queued', fit_score: 80, enrichment_status: 'skipped',
        finding: f.sentence, finding_kind: f.kind, finding_data: f.data, finding_checked_at: new Date().toISOString(), finding_attempted_at: new Date().toISOString(),
        notes: `[weekly prospecting ${today}] keyword "${pair.keyword}" p${pair.page}; ${found.title}; email via ${via}`, source_keyword: pair.keyword,
      })
      // Loud: a failed write must not look like a quiet week. Code only: Postgres messages can quote the email (public log).
      if (error) throw new Error(`insert failed (code ${error.code ?? 'unknown'})`)
      seenEmail.add(found.email); seenDomain.add(c.domain); imported++
      added.push({ brand: c.storeName.trim(), name: found.name, email: found.email, vertical: pair.vertical, keyword: pair.keyword, opener: c.opener, via })
    }
    console.log(`${pair.vertical} / "${pair.keyword}" p${pair.page}: ${people.length} founders, ${cands.length} passed checks, ${dry ? 0 : imported} added`)
    if (!dry) {
      const { error } = await sb.from('prospect_search_log').upsert({ vertical: pair.vertical, keyword: pair.keyword, page: pair.page, founders: people.length, candidates: cands.length, imported, ran_at: new Date().toISOString() })
      if (error) throw new Error(`search log write failed: ${error.message}`)
    }
  }
  if (searches > 0 && searchErrors === searches) throw new Error(`every search failed (${searches})`)

  const { count: queued, error: qErr } = await sb.from('prospects').select('id', { count: 'exact', head: true }).eq('campaign', CAMPAIGN).eq('status', 'queued')
  if (qErr) throw new Error(`queue count: ${qErr.message}`)
  const summary = { searches, added: added.length, hunterLeft: dry ? hunterLeft : await hunterRemaining(), firecrawl: await firecrawlCredits(), reveals, queued, reasons, judgeCalls, judgeRejected: judgeRejects.length }
  console.log(`done: ${JSON.stringify({ ...summary, reasons: undefined })}`) // counts only (public log)
  if (judgeCalls >= 10 && judgeRejects.length / judgeCalls > 0.6) console.log(`final review rejected ${judgeRejects.length} of ${judgeCalls}: check its calibration`)

  if (dry) {
    const file = path.join(os.tmpdir(), `weekly-prospecting-dry-${today}.json`)
    fs.writeFileSync(file, JSON.stringify({ summary, added, judgeRejects }, null, 1))
    console.log(`dry run details (local only): ${file}`)
    return
  }
  // The scorecard reads drop reasons and review numbers from here (they used to live only in the email). Loud on failure.
  const { error: runErr } = await sb.from('prospecting_run').insert({
    campaign: CAMPAIGN, searches, added: added.length, queued_after: queued, reasons, judge_calls: judgeCalls, judge_rejected: judgeRejects.length,
    reveals, hunter_left: summary.hunterLeft, firecrawl_left: summary.firecrawl,
  })
  if (runErr) throw new Error(`prospecting_run write failed: ${runErr.message}`)
  await email(summary, added)
}

async function email(s: { searches: number; added: number; hunterLeft: number; firecrawl: number; reveals: number; queued: number | null; reasons: Record<string, number>; judgeCalls: number; judgeRejected: number }, added: Added[]) {
  const below = s.added < 10
  const judgeHot = s.judgeCalls >= 10 && s.judgeRejected / s.judgeCalls > 0.6
  const needs: Need[] = []
  if (below) needs.push({ text: `${s.added} added is below the 10 a week the send ramp needs. Likely cause: ${s.hunterLeft <= HUNTER_FLOOR && s.reveals >= MAX_REVEALS ? 'free lookup credits ran out' : 'few stores passed the checks'}. The next run tries new keywords automatically.` })
  if (judgeHot) needs.push({ text: `The final review rejected ${s.judgeRejected} of ${s.judgeCalls} candidates, which is most of them. Its calibration is worth a look.` })
  const sections: Section[] = []
  if (added.length) sections.push({ heading: `Added this week (${added.length})`, bullets: added.map((a) => `${a.brand} (${a.vertical}): ${a.name} <${a.email}> via ${a.via}. Opens with: ${a.opener}`) })
  const reasons = Object.entries(s.reasons).sort((x, y) => y[1] - x[1])
  if (reasons.length) sections.push({ heading: 'Dropped, by reason', rows: reasons.map(([r, n]) => ({ label: r.charAt(0).toUpperCase() + r.slice(1), value: n })) })
  if (judgeRejects.length) sections.push({ heading: 'Rejected at final review', bullets: judgeRejects.slice(0, 8), note: judgeRejects.length > 8 ? `First 8 of ${judgeRejects.length}.` : undefined })
  sections.push({ heading: 'Credits and searches', rows: [
    { label: 'Searches run', value: s.searches },
    { label: 'Hunter searches left this month', value: s.hunterLeft },
    { label: 'Firecrawl credits left', value: `${s.firecrawl} (floor ${CREDIT_FLOOR})` },
    { label: 'Reveals used', value: s.reveals },
  ] })
  const report: Report = {
    agent: 'Shopify prospects',
    date: new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }),
    status: needs.length ? 'attention' : 'ok',
    headline: `${s.added} founder${s.added === 1 ? '' : 's'} added to the Shopify campaign this week. Queue is now ${s.queued}.`,
    needs,
    stats: [
      { label: 'Added this week', value: s.added, note: 'target 10' },
      { label: 'In the queue', value: s.queued ?? 0 },
      { label: 'Passed final review', value: `${s.judgeCalls - s.judgeRejected} of ${s.judgeCalls}` },
      { label: 'Hunter searches left', value: s.hunterLeft },
    ],
    sections,
    footer: 'Sent by the weekly Shopify prospecting run. Queued founders get the approved v21 email automatically. To hold one, set its status to held.',
  }
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { Authorization: `Bearer ${env('RESEND_CONFIRMATION_API_KEY')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: 'Max Wexley <maxwexley@wexadvisory.com>', to: TO, subject: `Shopify prospects: ${s.added} added this week (queue ${s.queued})${below ? ' - below target' : ''}`, html: renderReportHtml(report), text: renderReportText(report) }),
  })
  if (!r.ok) throw new Error(`summary email failed: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`)
  console.log('summary email sent')
}

main().catch((e) => { console.error(`FAILED: ${(e as Error).message}`); process.exit(1) })
