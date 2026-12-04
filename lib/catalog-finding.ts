// Shopify brands campaign (Max, 2026-12-03: "one industry at a time with a real finding per business"; e-com first).
// Turns a store's public catalog (/products.json) into one checkable sentence for the first email, or null when
// nothing is notable (then no catalog email goes out). Pure: no imports, so scripts/catalog-finding.test.mts runs it
// with plain node. Fetching lives in lib/catalog-fetch.ts.

export type CatalogVariant = { title?: string; available: boolean; price: string }
export type CatalogProduct = { title: string; product_type?: string; variants: CatalogVariant[] }
export type CatalogFinding = {
  kind: 'sold_out' | 'sizes_out'
  sentence: string
  data: { total: number; soldOut: number; sizesOut: number; examples: string[] }
}

// Not real stock: gift cards, wrap, free samples, swap inserts. Never counted.
const NOT_STOCK = /\b(gift ?cards?|gift ?certificates?|gift ?wrap|gift ?bag|e-?gift|samples?|insert|shipping protection|route protection|donation)\b/i
// Counted, but a weak example to quote back to a founder.
// "free" / "gift with": giveaways ("White Logo Tee (Free Tee with 6th Order)", seen on a real store 2026-12-04).
const WEAK_EXAMPLE = /\b(bundles?|promo|kits?|sets?|duo|trio|mystery|free|gift with|giveaway)\b/i

// Thresholds: a finding has to be big enough that the founder would not shrug at it.
const SOLD_OUT_MIN = 5
const SOLD_OUT_SHARE = 0.08
const SIZES_OUT_MIN = 10
const SIZES_OUT_SHARE = 0.15
const MIN_PRODUCTS = 10

/** Should a daily catalog run be reported as failed? Every store errored, or most of a real batch did. */
export const runFailed = (r: { checked: number; errors: string[] }) =>
  (r.checked === 0 && r.errors.length > 0) || (r.errors.length >= 3 && r.errors.length > r.checked)

/** "https://www.Chunks.shop/x" -> "chunks.shop" */
export const storeDomain = (website: string | null | undefined): string | null => {
  if (!website) return null
  try { return new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`).hostname.replace(/^www\./, '').toLowerCase() } catch { return null }
}

const isFree =(p: CatalogProduct) => p.variants.every((v) => Number(v.price) === 0)

/** "ESSENTIAL SKORT" -> "Essential Skort"; mixed-case titles are left alone. */
export function tidyTitle(t: string): string {
  const s = t.replace(/\s+/g, ' ').trim()
  return /[a-z]/.test(s) ? s : s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
}

function examples(products: CatalogProduct[], n: number): string[] {
  const out: string[] = []
  for (const p of products) {
    const t = tidyTitle(p.title)
    if (WEAK_EXAMPLE.test(`${p.title} ${p.product_type ?? ''}`) || t.length > 45 || /["“”]/.test(t)) continue
    if (!out.some((o) => o.toLowerCase() === t.toLowerCase())) out.push(t)
    if (out.length === n) break
  }
  return out
}

const quoteList = (xs: string[]) => xs.map((x) => `"${x}"`).join(' and ')

export function catalogFinding(domain: string, all: CatalogProduct[]): CatalogFinding | null {
  const products = all.filter((p) => p.variants?.length && !NOT_STOCK.test(`${p.title} ${p.product_type ?? ''}`) && !isFree(p))
  const total = products.length
  if (total < MIN_PRODUCTS) return null
  const soldOutList = products.filter((p) => p.variants.every((v) => !v.available))
  const sizesOutList = products.filter((p) => p.variants.length > 1 && p.variants.some((v) => !v.available) && p.variants.some((v) => v.available))
  const soldOut = soldOutList.length
  const sizesOut = sizesOutList.length

  if (soldOut >= SOLD_OUT_MIN && soldOut / total >= SOLD_OUT_SHARE) {
    const ex = examples(soldOutList, 2)
    if (ex.length) {
      return {
        kind: 'sold_out',
        sentence: `${soldOut} of the ${total} products on ${domain} show as sold out right now, including ${quoteList(ex)}.`,
        data: { total, soldOut, sizesOut, examples: ex },
      }
    }
  }
  if (sizesOut >= SIZES_OUT_MIN && sizesOut / total >= SIZES_OUT_SHARE) {
    // Quote the product with the largest share of its options gone: "7 of its 8" lands, "1 of its 7" does not.
    const outShare = (p: CatalogProduct) => p.variants.filter((v) => !v.available).length / p.variants.length
    const ex = examples([...sizesOutList].sort((a, b) => outShare(b) - outShare(a)), 1)
    if (ex.length) {
      const p = sizesOutList.find((x) => tidyTitle(x.title) === ex[0])!
      const out = p.variants.filter((v) => !v.available).length
      return {
        kind: 'sizes_out',
        sentence: `${sizesOut} of the ${total} products on ${domain} have at least one size or option sold out right now, including "${ex[0]}" (${out} of its ${p.variants.length} options).`,
        data: { total, soldOut, sizesOut, examples: ex },
      }
    }
  }
  return null
}
