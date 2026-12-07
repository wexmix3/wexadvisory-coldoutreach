// Shopify-brand categories for the "Shopify brands" campaign (Max, 2026-12-06: "WE NEED MORE PROSPECTS" -> widen past
// fitness to year-round Shopify categories). Pure, no imports, so the weekly prospecting job and the daily catalog check
// (lib/catalog-fetch.ts) share one definition and node tests can run it directly.
//
// A prospect's category is stored in prospects.industry as "E-commerce (Shopify): <vertical>". The daily catalog check
// then only quotes a product from that category (a supplement brand's hoodie is merch; a founder shrugs at it).

import type { CatalogProduct } from './catalog-finding'

export type Vertical = 'apparel' | 'nutrition' | 'skincare' | 'pet' | 'coffee' | 'home'

type Def = { keywords: string[]; core: RegExp }

// keywords: Apollo q_keywords matches company names, so these are words that appear in brand names.
// core: what the brand actually sells. Used three ways: the store must mostly sell it (wrong-store check), the quoted
// example must be one (never merch), and the daily refresh keeps quoting one.
export const VERTICALS: Record<Vertical, Def> = {
  apparel: {
    keywords: ['athletics', 'activewear', 'apparel', 'athletic', 'sport', 'running', 'yoga', 'golf', 'tennis', 'cycling', 'clothing', 'basics', 'outdoor', 'threads'],
    core: /\b(shirts?|tees?|tops?|tanks?|bras?|leggings?|tights?|shorts?|pants?|joggers?|jackets?|vests?|hoodies?|pullovers?|sweat\w*|crews?|crewneck|socks?|skorts?|skirts?|dress(es)?|polos?|jerseys?|bombers?|flannels?|fleeces?|quarter[- ]zip|half[- ]zip|zip[- ]up|rompers?|bodysuits?|onesies?|singlets?|unitards?|tunics?|cardigans?|sweaters?|coats?|anoraks?|windbreakers?|trousers?|denim|jeans|chinos?|overalls?)\b/i,
  },
  nutrition: {
    keywords: ['nutrition', 'supplements', 'labs', 'protein', 'vitamins', 'superfoods', 'wellness'],
    core: /\b(protein|whey|isolate|casein|creatine|pre-?workout|bcaas?|eaas?|aminos?|electrolytes?|hydration|vitamins?|multivitamin|supplements?|capsules?|softgels?|gummies|powders?|collagen|greens|omega|magnesium|zinc|ashwagandha|nootropics?|probiotics?|prebiotics?|bars?|shakes?|creatine|glutamine|fat burner|thermogenic|berberine|nmn|turmeric|elderberry)\b/i,
  },
  skincare: {
    keywords: ['skincare', 'skin care', 'beauty', 'cosmetics', 'botanicals', 'apothecary'],
    core: /\b(serums?|creams?|cleansers?|moisturi[sz]ers?|spf|sunscreens?|balms?|masks?|toners?|oils?|lotions?|scrubs?|exfoliants?|lip\w*|mists?|soaps?|body wash|shampoo|conditioner|deodorant|essence|retinol|peptide)\b/i,
  },
  pet: {
    keywords: ['pet', 'pets', 'dog', 'canine', 'pawz'],
    core: /\b(dogs?|cats?|pets?|pupp(y|ies)|kittens?|treats?|chews?|leash(es)?|collars?|harness(es)?|kibble|pet food|dog food|cat food|litter)\b/i,
  },
  coffee: {
    keywords: ['coffee', 'roasters', 'roasting', 'tea', 'matcha'],
    core: /\b(coffees?|espresso|roasts?|beans?|cold brew|teas?|matcha|chai|blends?|decaf|pods?|single origin|whole bean|ground)\b/i,
  },
  home: {
    keywords: ['home goods', 'candle', 'candles', 'linen', 'ceramics', 'home decor'],
    core: /\b(candles?|blankets?|throws?|pillows?|sheets?|duvets?|towels?|mugs?|vases?|planters?|bowls?|plates?|linens?|diffusers?|rugs?|quilts?|napkins?|tablecloths?|wax melts?)\b/i,
  },
}

export const VERTICAL_NAMES = Object.keys(VERTICALS) as Vertical[]
export const INDUSTRY_PREFIX = 'E-commerce (Shopify)'
export const industryFor = (v: Vertical) => `${INDUSTRY_PREFIX}: ${v}`

/** "E-commerce (Shopify): nutrition" -> 'nutrition'; anything else -> null (no category filter). */
export function verticalOf(industry: string | null | undefined): Vertical | null {
  const m = industry?.match(/^E-commerce \(Shopify\):\s*(\w+)$/)
  return m && (VERTICAL_NAMES as string[]).includes(m[1]) ? (m[1] as Vertical) : null
}

const text = (p: CatalogProduct & { tags?: string[] | string }) =>
  `${p.title} ${p.product_type ?? ''} ${Array.isArray(p.tags) ? p.tags.join(' ') : p.tags ?? ''}`

/** Is this product what a brand in this category actually sells? (title + product_type only: tags are too noisy) */
export const isCore = (v: Vertical) => (p: CatalogProduct) => VERTICALS[v].core.test(`${p.title} ${p.product_type ?? ''}`)

/** Share of the catalog that is this category's core product. A real brand in the category is well above 0.3. */
export function verticalShare(products: CatalogProduct[], v: Vertical): number {
  if (!products.length) return 0
  return products.filter((p) => VERTICALS[v].core.test(text(p))).length / products.length
}

const tokens = (s: string) => s.toLowerCase().replace(/&/g, ' and ').split(/[^a-z0-9]+/).filter((w) => w.length >= 3)
const STOP = new Set(['the', 'and', 'co', 'inc', 'llc', 'shop', 'store', 'official', 'brand', 'apparel', 'sport', 'sports', 'nutrition', 'wellness', 'athletics', 'athletic', 'supplements', 'labs', 'coffee', 'company'])

/**
 * Share of products whose Shopify `vendor` is the store's own brand. A reseller (Pure Nutrition selling Joyride, Running
 * Wylder selling Chunks) is mostly other brands' vendors. Blank vendor counts as own brand (Shopify defaults it).
 */
export function ownBrandShare(products: (CatalogProduct & { vendor?: string })[], storeName: string, domain: string): number {
  if (!products.length) return 0
  const own = new Set([...tokens(storeName), ...tokens(domain.split('.')[0])].filter((w) => !STOP.has(w)))
  const compact = domain.split('.')[0].toLowerCase()
  const mine = products.filter((p) => {
    const v = (p.vendor ?? '').trim()
    if (!v) return true
    const vt = tokens(v)
    return vt.some((w) => own.has(w)) || compact.includes(v.toLowerCase().replace(/[^a-z0-9]/g, ''))
  })
  return mine.length / products.length
}

// Out of season right now: these gaps are deliberate, and quoting them makes us look like we don't know the business
// (Saturday Swimwear / HydroChic held 2026-12-05). Northern-hemisphere US brands.
const SEASONAL: { re: RegExp; offMonths: number[] }[] = [
  { re: /\b(swim\w*|bikinis?|one[- ]piece|rash ?guards?|board ?shorts?|cover[- ]?ups?)\b/i, offMonths: [10, 11, 12, 1, 2, 3] },
  { re: /\b(ski|skis|snowboard\w*|snow pants|base ?layers?)\b/i, offMonths: [4, 5, 6, 7, 8, 9] },
]

/** Is a big part of this catalog out of season this month? (month 1-12) */
export function offSeason(products: CatalogProduct[], month: number): boolean {
  if (!products.length) return false
  return SEASONAL.some((s) => s.offMonths.includes(month) && products.filter((p) => s.re.test(text(p))).length / products.length > 0.25)
}
