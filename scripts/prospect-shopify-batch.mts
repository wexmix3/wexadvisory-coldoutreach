// Free prospecting batch for the Shopify brands campaign. No reveals, no credits.
// keyword -> Apollo people/search (free, US founders) -> guess store domain from the company name -> confirm it is
// that brand's Shopify store (/meta.json name) -> catalog finding. Output: candidates worth a reveal.
// node --no-warnings scripts/prospect-shopify-batch.mts .env.local candidates-<date>.local.json kw1 kw2 ...
// Proven 2026-12-04: 10 keywords -> 259 founders -> 33 brands with a finding, 0 credits. Then reveal with scripts/reveal-founders.mjs.
import fs from 'node:fs'
import { catalogFinding, type CatalogProduct } from '../lib/catalog-finding.ts'

const [envFile, outFile, ...keywords] = process.argv.slice(2)
const key = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find((l) => l.startsWith('FIRECRAWL_API_KEY='))!.split('=').slice(1).join('=').trim()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const UA = { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }

// RECO conflict: never prospect brands that compete with RECO's recovery tools.
const RECO_CONFLICT = /\b(recovery|massage|percussion|compression|sauna|cold plunge|ice bath|cupping|cryo)\b/i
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

async function json(url: string, ms = 8000): Promise<unknown> {
  try {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms), redirect: 'follow' })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}

// The guessed domain must be a Shopify store whose own name shares a distinctive word with the Apollo company name.
async function confirmStore(org: string, domain: string): Promise<string | null> {
  const meta = (await json(`https://${domain}/meta.json`)) as { name?: string; myshopify_domain?: string } | null
  if (!meta?.name || !meta.myshopify_domain) return null
  const want = tokens(org).filter((w) => !GENERIC.has(w) && w.length >= 4 && !['activewear', 'apparel', 'athletics', 'nutrition', 'fitness', 'wear'].includes(w))
  const have = tokens(meta.name).join(' ') + ' ' + domain.replace(/\W/g, '')
  return want.length && want.some((w) => have.includes(w)) ? meta.name : null
}

async function catalog(domain: string): Promise<CatalogProduct[] | null> {
  const products: CatalogProduct[] = []
  for (let page = 1; page <= 7; page++) { // 7 pages so a store over 1,500 products can trip tooBig
    const b = (await json(`https://${domain}/products.json?limit=250&page=${page}`, 12000)) as { products?: CatalogProduct[] } | null
    if (!b || !Array.isArray(b.products)) return page === 1 ? null : products
    products.push(...b.products)
    if (b.products.length < 250) break
  }
  return products
}

async function search(q: string) {
  const r = await fetch('https://api.firecrawl.dev/v2/scrape', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ alexandria: [{ provider: 'apollo', capability: 'people/search', options: { q_keywords: q, person_titles: ['founder', 'co-founder', 'owner', 'ceo'], person_locations: ['United States'], per_page: 100, page: 1 } }] }) })
  const j = await r.json() as { success?: boolean; data?: { alexandria?: { error?: unknown; data?: { people?: any[] } }[] }; error?: string }
  const a = j?.data?.alexandria?.[0]
  if (!a || a.error) throw new Error(`search "${q}": ${JSON.stringify(a?.error ?? j.error ?? j).slice(0, 160)}`)
  return a.data?.people ?? []
}

const seenOrg = new Set<string>()
const results: any[] = []
const stats = { people: 0, withEmail: 0, orgs: 0, conflict: 0, noDomain: 0, noFinding: 0, tooBig: 0, ready: 0 }
for (const [i, q] of keywords.entries()) {
  if (i) await sleep(7000) // free plan: about 10 requests a minute
  let people: any[]
  try { people = await search(q) } catch (e) { console.log((e as Error).message); continue }
  stats.people += people.length
  const byOrg = new Map<string, any>()
  for (const p of people) {
    if (!p.has_email || !p.organization?.name) continue
    stats.withEmail++
    const org = p.organization.name as string
    if (seenOrg.has(org.toLowerCase()) || byOrg.has(org)) continue
    byOrg.set(org, p)
  }
  await Promise.all([...byOrg.entries()].map(async ([org, p]) => {
    seenOrg.add(org.toLowerCase()); stats.orgs++
    if (RECO_CONFLICT.test(org)) { stats.conflict++; return }
    let domain: string | null = null, storeName: string | null = null
    for (const d of domainGuesses(org)) { const n = await confirmStore(org, d); if (n) { domain = d; storeName = n; break } }
    if (!domain) { stats.noDomain++; return }
    const products = await catalog(domain)
    if (!products) { stats.noDomain++; return }
    if (products.length > 1500) { stats.tooBig++; return }
    const f = catalogFinding(domain, products)
    if (!f) { stats.noFinding++; return }
    stats.ready++
    results.push({ keyword: q, org, storeName, domain, person_id: p.id, title: p.title, products: products.length, kind: f.kind, sentence: f.sentence })
  }))
  console.log(`"${q}": ${people.length} founders, running total ready ${stats.ready}`)
}
fs.writeFileSync(outFile, JSON.stringify(results, null, 1))
console.log(JSON.stringify(stats))
for (const r of results) console.log(`${r.org.padEnd(28)} ${r.domain.padEnd(26)} ${String(r.products).padStart(4)} ${r.kind.padEnd(9)} ${r.title}`)
