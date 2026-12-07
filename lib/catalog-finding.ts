// Shopify brands campaign (Max, 2026-12-03: "one industry at a time with a real finding per business"; e-com first).
// Turns a store's public catalog (/products.json) into one checkable sentence for the first email, or null when
// nothing is notable (then no catalog email goes out). Pure: no imports, so scripts/catalog-finding.test.mts runs it
// with plain node. Fetching lives in lib/catalog-fetch.ts.

export type CatalogVariant = { title?: string; available: boolean; price: string }
export type CatalogProduct = { title: string; product_type?: string; variants: CatalogVariant[]; options?: { name: string; values?: string[] }[] }

// What one of a product's variants is, in a shopper's words. Only used when exactly ONE option actually varies: most
// apparel variants are size x color x length combinations (WOLACO, Arrowhead, Capelli on 2026-12-07), and calling those
// "sizes" would be false. Anything else is "options".
const UNIT: [RegExp, string][] = [[/size/i, 'sizes'], [/colou?r/i, 'colors'], [/flavou?r/i, 'flavors'], [/scent/i, 'scents'], [/length|inseam/i, 'lengths']]
export function variantUnit(p: CatalogProduct): string {
  const varying = (p.options ?? []).filter((o) => (o.values?.length ?? 0) > 1)
  if (varying.length !== 1) return 'options'
  return UNIT.find(([re]) => re.test(varying[0].name))?.[1] ?? 'options'
}
export type CatalogFinding = {
  kind: 'sold_out' | 'sizes_out'
  sentence: string
  data: { total: number; soldOut: number; sizesOut: number; examples: string[] }
}

// Not real stock: gift cards, wrap, free samples, swap inserts. Never counted.
const NOT_STOCK = /\b(gift ?cards?|gift ?certificates?|gift ?wrap|gift ?bag|e-?gift|samples?|insert|shipping protection|route protection|donation)\b/i
// Counted, but a weak example to quote back to a founder.
// "free" / "gift with": giveaways ("White Logo Tee (Free Tee with 6th Order)", seen on a real store 2026-12-04).
// v21 review 2026-12-05 (aios context/cold-email-standard.md): never quote something a brand runs out of on purpose
// or that isn't its real product: collabs ("Kofuzi X PATH Cap"), seasonal/limited runs ("SEASONAL FLAVOR: Mango"),
// multipacks, and merch (caps, bottles, frothers) - a founder shrugs at those.
const WEAK_EXAMPLE = /\b(bundles?|promo|kits?|sets?|duo|trio|mystery|free|gift with|giveaway|x|collab|seasonal|limited|pre-?order|packs?|hats?|caps?|snapbacks?|beanies?|stickers?|bottles?|frothers?|shakers?|tumblers?|mugs?|totes?|halloween|christmas|xmas|holiday|valentines?|easter|thanksgiving|spooky|pumpkin|spider web|wholesale|series|editions?|variety|minis?|personali[sz]ed|custom)\b/i

// Thresholds: a finding has to be big enough that the founder would not shrug at it.
const SOLD_OUT_MIN = 5
const SOLD_OUT_SHARE = 0.08
const SIZES_OUT_MIN = 10
const SIZES_OUT_SHARE = 0.15
const MIN_PRODUCTS = 10
// Above this share the gaps are almost always deliberate (end of season, retired colorways, pre-order setups) or a data
// quirk: Janji 80%, rabbit 71%, Year of Ours 96% of products with a variant out (2026-12-04). No finding.
const MAX_SHARE = 0.6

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

/**
 * A product title as a person would say it in an email.
 * "The Brain Complex (4-IN-1 Natural Nootropic)" -> "Brain Complex"; "Djuna Tee - Black/Creme" -> "Djuna Tee in black/creme";
 * "Yukari Windshield Glossy Black, D+ Water Gray" -> "Yukari Windshield Glossy Black"; trademark marks dropped.
 */
export function cleanName(title: string): string {
  let s = tidyTitle(title).replace(/[™®©]/g, '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/^the\s+/i, '').split(',')[0]
  const dash = s.split(/\s+-\s+/)
  if (dash.length > 1) s = `${dash[0]} in ${dash.slice(1).join(' ').toLowerCase()}`
  return s.replace(/\s+/g, ' ').trim()
}

/** "Pointe Glow Band Leggings" and "Skin Flare Pants in black" are plural; "Run Tight in black" and "Canvas Tote" are not. */
const SINGULAR_S = /^(canvas|atlas|iris|tennis|bus|gas|lens|chaos|bias|plus|pegasus|nexus|apparatus|series|species)$/i
const isPlural = (name: string) => {
  // Head noun comes before " in <color>", " with ..." or " for ..." ("Capris Leggings with Pockets", "Dress for Dogs and Cats").
  const last = name.split(/\s+(?:in|with|for)\s+/)[0].split(/\s+/).pop() ?? ''
  return /[^su]s$/i.test(last) && !SINGULAR_S.test(last)
}
const verb = (name: string) => (isPlural(name) ? 'are' : 'is')

/** Up to n quotable products, each with the clean name we print, so counts are always read off the same product. */
function examples(products: CatalogProduct[], n: number): { name: string; product: CatalogProduct }[] {
  const out: { name: string; product: CatalogProduct }[] = []
  for (const p of products) {
    const t = cleanName(p.title)
    // Must start with a letter: "~ 5x Berberine..." (a real title, 2026-12-06) reads as junk after "Your".
    // No dashes of any kind: the send gate blocks em dashes, and a blocked email still takes a daily slot.
    if (WEAK_EXAMPLE.test(`${p.title} ${p.product_type ?? ''}`) || t.length < 3 || t.length > 45 || /["“”:–—[\]|]/.test(t) || !/^\p{L}/u.test(t) || /#|(^|\s)'|'(\s|$)/.test(t)) continue
    if (!out.some((o) => o.name.toLowerCase() === t.toLowerCase())) out.push({ name: t, product: p })
    if (out.length === n) break
  }
  return out
}

/** opts.isCore: only quote a product the brand actually sells (lib/shopify-verticals.ts); counts still cover the whole catalog. */
export function catalogFinding(domain: string, all: CatalogProduct[], opts: { isCore?: (p: CatalogProduct) => boolean } = {}): CatalogFinding | null {
  const core = opts.isCore ?? (() => true)
  const products = all.filter((p) => p.variants?.length && !NOT_STOCK.test(`${p.title} ${p.product_type ?? ''}`) && !isFree(p))
  const total = products.length
  if (total < MIN_PRODUCTS) return null
  const soldOutList = products.filter((p) => p.variants.every((v) => !v.available))
  const sizesOutList = products.filter((p) => p.variants.length > 1 && p.variants.some((v) => !v.available) && p.variants.some((v) => v.available))
  const soldOut = soldOutList.length
  const sizesOut = sizesOutList.length

  // The first email opens on this sentence (initial v21): their product first, then the count. Never a raw count plus
  // a domain, which reads like a scrape (fresh-context review 2026-12-05).
  // MAX_SHARE applies to the kind of gap being quoted (a 23% fully-sold-out fact stays true even if many other products
  // are missing a size).
  if (soldOut >= SOLD_OUT_MIN && soldOut / total >= SOLD_OUT_SHARE && soldOut / total <= MAX_SHARE) {
    const ex = examples(soldOutList.filter(core), 2).map((e) => e.name)
    if (ex.length) {
      return {
        kind: 'sold_out',
        sentence: `Your ${ex[0]} ${verb(ex[0])} sold out, and so are ${soldOut - 1} other products on your site.`,
        data: { total, soldOut, sizesOut, examples: ex },
      }
    }
  }
  if (sizesOut >= SIZES_OUT_MIN && sizesOut / total >= SIZES_OUT_SHARE && sizesOut / total <= MAX_SHARE) {
    // Quote the product with the largest share of its options gone: "7 of its 8" lands, "1 of its 7" does not.
    const outShare = (p: CatalogProduct) => p.variants.filter((v) => !v.available).length / p.variants.length
    const [pick] = examples(sizesOutList.filter(core).sort((a, b) => outShare(b) - outShare(a)), 1)
    // "1 of 4 variants" is too weak a fact to open an email on: the quoted product must be at least half out.
    if (pick && pick.product.variants.filter((v) => !v.available).length / pick.product.variants.length >= 0.5) {
      // Counts come from the exact product named, never a lookup by name (two titles can clean to the same name).
      const p = pick.product
      const out = p.variants.filter((v) => !v.available).length
      return {
        kind: 'sizes_out',
        // "variants" is Shopify jargon and "have gaps" read as unnatural (Haiku review, twice, 12-07). "Partly sold out"
        // is true of every product counted in sizesOut (some variants out, some in).
        sentence: `Your ${pick.name} ${verb(pick.name)} sold out in ${out} of ${p.variants.length} ${variantUnit(p)}, and ${sizesOut - 1} other products are partly sold out too.`,
        data: { total, soldOut, sizesOut, examples: [pick.name] },
      }
    }
  }
  return null
}
