import type { SupabaseClient } from '@supabase/supabase-js'
import { catalogFinding, storeDomain, type CatalogProduct } from './catalog-finding'
import { FINDING_MAX_AGE_HOURS, SHOPIFY_CAMPAIGN } from './campaign-routing'
import { isCore, verticalOf } from './shopify-verticals'

// Reads a Shopify store's public catalog. Most Shopify stores serve /products.json without auth; a store that
// doesn't (not Shopify, or the endpoint is closed) gets kind 'no_catalog' and no catalog email.
const PAGE_SIZE = 250
const MAX_PAGES = 8 // 2,000 products is far past a $1-20M brand's catalog
const PAGE_TIMEOUT_MS = 10_000

export class NoCatalogError extends Error {}

/** deadline: epoch ms after which the whole fetch (all pages) is abandoned, so one slow store can't eat the run. */
export async function fetchCatalog(domain: string, deadline = Date.now() + 30_000): Promise<CatalogProduct[]> {
  const products: CatalogProduct[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const left = deadline - Date.now()
    if (left < 1_000) throw new Error(`${domain}: out of time after ${page - 1} page(s)`)
    const res = await fetch(`https://${domain}/products.json?limit=${PAGE_SIZE}&page=${page}`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(PAGE_TIMEOUT_MS, left)),
      cache: 'no-store',
    })
    if (res.status === 404 || res.status === 401 || res.status === 403) throw new NoCatalogError(`HTTP ${res.status}`)
    if (!res.ok) throw new Error(`${domain}: HTTP ${res.status}`)
    let body: { products?: CatalogProduct[] }
    try { body = await res.json() } catch { throw new NoCatalogError('not JSON') }
    if (!Array.isArray(body.products)) throw new NoCatalogError('no products array')
    products.push(...body.products)
    if (body.products.length < PAGE_SIZE) break
  }
  return products
}

export type CatalogRunResult = { checked: number; findings: number; noFinding: number; noCatalog: number; errors: string[]; stoppedEarly: boolean }

/**
 * Checks queued Shopify-campaign prospects not attempted in the last FINDING_MAX_AGE_HOURS. Runs daily before
 * send-scheduled. Every attempt stamps finding_attempted_at, so a store that keeps erroring moves to the back
 * instead of taking the same slots every day; a transient error leaves the old finding in place to age out.
 */
export async function runCatalogFindings(sb: SupabaseClient, opts: { limit?: number; budgetMs?: number } = {}): Promise<CatalogRunResult> {
  const t0 = Date.now()
  const budget = opts.budgetMs ?? 45_000
  const staleBefore = new Date(Date.now() - FINDING_MAX_AGE_HOURS * 3600_000).toISOString()
  const { data, error } = await sb.from('prospects').select('id, business_name, website, industry')
    .eq('campaign', SHOPIFY_CAMPAIGN).eq('status', 'queued')
    .or(`finding_attempted_at.is.null,finding_attempted_at.lt.${staleBefore}`)
    .order('finding_attempted_at', { ascending: true, nullsFirst: true })
    .limit(opts.limit ?? 25)
  if (error) throw new Error(`catalog-findings query failed: ${error.message}`)

  const r: CatalogRunResult = { checked: 0, findings: 0, noFinding: 0, noCatalog: 0, errors: [], stoppedEarly: false }
  for (const p of data ?? []) {
    if (Date.now() - t0 > budget - 5_000) { r.stoppedEarly = true; break }
    const now = () => new Date().toISOString()
    const domain = storeDomain(p.website)
    let update: Record<string, unknown>
    try {
      if (!domain) throw new NoCatalogError('no website')
      // A prospect with a category only ever has a core product quoted (a supplement brand's hoodie is merch).
      const v = verticalOf(p.industry)
      const f = catalogFinding(domain, await fetchCatalog(domain, t0 + budget), v ? { isCore: isCore(v) } : {})
      update = f
        ? { finding: f.sentence, finding_kind: f.kind, finding_data: f.data }
        : { finding: null, finding_kind: 'none', finding_data: null }
      if (f) r.findings++; else r.noFinding++
      update.finding_checked_at = now()
    } catch (err) {
      if (err instanceof NoCatalogError) {
        update = { finding: null, finding_kind: 'no_catalog', finding_data: { reason: err.message }, finding_checked_at: now() }
        r.noCatalog++
      } else {
        // Transient (5xx, 429, timeout): keep whatever was there; it can't be quoted once it is over a day old.
        r.errors.push(`${p.business_name}: ${err instanceof Error ? err.message : 'Unknown'}`)
        update = {}
      }
    }
    const { error: uErr } = await sb.from('prospects').update({ ...update, finding_attempted_at: now() }).eq('id', p.id)
    if (uErr) throw new Error(`catalog-findings write failed for ${p.business_name}: ${uErr.message}`)
    if (Object.keys(update).length) r.checked++
  }
  return r
}

export { runFailed } from './catalog-finding'
