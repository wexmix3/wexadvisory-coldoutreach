// Tests for lib/catalog-finding.ts against real catalogs captured 2026-12-03 (scripts/capture-catalog-fixture.mjs).
// Asserts structure and invariants, never exact sentences. Run: node scripts/catalog-finding.test.mts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { catalogFinding, cleanName, tidyTitle, variantUnit, type CatalogProduct } from '../lib/catalog-finding.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const load = (d: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/catalog/${d}.json`, import.meta.url), 'utf8')) as { domain: string; products: CatalogProduct[] }

const expected: Record<string, 'sold_out' | 'sizes_out' | null> = {
  'chunks.shop': 'sold_out', // 51 of 224 fully sold out
  'nopalera.co': 'sold_out', // 11 of 73, but most are bundles: example must not be one
  'birddogs.com': null, // 186 of 282 (69%) with a variant out: over MAX_SHARE 0.6, too likely deliberate to quote (v21 rule 2026-12-05)
  'belynkey.com': 'sizes_out', // 5 sold out (2%); 95 with a size out
  'ameandlulu.com': null, // 6% sold out, 3% sizes out: nothing worth an email (ChatGPT fallback case)
}

for (const [domain, kind] of Object.entries(expected)) {
  t(`${domain}: ${kind ?? 'no finding'}`, () => {
    const f = catalogFinding(domain, load(domain).products)
    assert.equal(f?.kind ?? null, kind)
    if (!f) return
    assert.ok(f.data.examples.length >= 1, 'has an example product')
    for (const ex of f.data.examples) {
      assert.doesNotMatch(ex, /gift|sample|bundle|duo|trio|set\b|\bx\b|seasonal|pack\b|cap\b|bottle/i, 'example is a real product, not a gift card, bundle, collab or merch')
    }
    // v21 opens on their product (never a count + domain, which reads like a scrape).
    assert.ok(f.sentence.startsWith(`Your ${f.data.examples[0]} `), 'leads with their product')
    assert.ok(!f.sentence.includes(domain), 'no bare domain in the sentence')
    const counted = f.kind === 'sold_out' ? f.data.soldOut : f.data.sizesOut
    assert.ok(f.sentence.includes(` ${counted - 1} other products`), 'count in the sentence matches the data')
    assert.ok(f.sentence.length < 200, 'short enough to open an email')
    assert.doesNotMatch(f.sentence, /\{\{|undefined|null|NaN|[™®]|\bthe the\b|"/i)
  })
}

t('gift cards, free samples and tiny stores never count', () => {
  const v = (available: boolean, price = '20.00') => ({ available, price })
  const gifts = Array.from({ length: 20 }, (_, i) => ({ title: `Gift Card ${i}`, product_type: 'Gift Cards', variants: [v(false)] }))
  const free = Array.from({ length: 20 }, (_, i) => ({ title: `Thing ${i}`, variants: [v(false, '0.00')] }))
  assert.equal(catalogFinding('x.com', [...gifts, ...free]), null)
  assert.equal(catalogFinding('x.com', Array.from({ length: 9 }, (_, i) => ({ title: `P${i}`, variants: [v(false)] }))), null)
})

t('a giveaway is never the quoted example', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    { title: 'White Logo Tee (Free Tee with 6th Order)', variants: [v(false)] },
    ...Array.from({ length: 9 }, (_, i) => ({ title: `Mango Whey ${i}`, variants: [v(false)] })),
    ...Array.from({ length: 30 }, (_, i) => ({ title: `Other ${i}`, variants: [v(true)] })),
  ]
  const f = catalogFinding('x.com', products)!
  assert.equal(f.kind, 'sold_out')
  assert.doesNotMatch(f.sentence, /Free Tee/)
})

t('all-caps titles are tidied, mixed case left alone', () => {
  assert.equal(tidyTitle('ESSENTIAL SKORT'), 'Essential Skort')
  assert.equal(tidyTitle('Ursa Claw in Lilac Sparkle'), 'Ursa Claw in Lilac Sparkle')
})

t('product names read like a person wrote them (v21 review 2026-12-05)', () => {
  assert.equal(cleanName('The Brain Complex (4-IN-1 Natural Nootropic)'), 'Brain Complex')
  assert.equal(cleanName("Men's SuperWarm™ Run Tight - Black"), "Men's SuperWarm Run Tight in black")
  assert.equal(cleanName('Djuna Oversized Crop Jersey Tee - Black/Creme'), 'Djuna Oversized Crop Jersey Tee in black/creme')
  assert.equal(cleanName('Yukari Windshield Glossy Black, D+ Water Gray'), 'Yukari Windshield Glossy Black')
  assert.equal(cleanName('ESSENTIAL SKORT'), 'Essential Skort')
})

t('singular and plural products get the right verb', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const store = (title: string) => [
    ...Array.from({ length: 6 }, () => ({ title, variants: [v(false)] })).slice(0, 1),
    ...Array.from({ length: 5 }, (_, i) => ({ title: `Other Thing ${i}`, variants: [v(false)] })),
    ...Array.from({ length: 40 }, (_, i) => ({ title: `In Stock ${i}`, variants: [v(true)] })),
  ]
  assert.match(catalogFinding('x.com', store('Skin Flare Pants - Black/White'))!.sentence, /^Your Skin Flare Pants in black\/white are sold out/)
  assert.match(catalogFinding('x.com', store("Men's Run Tight - Black"))!.sentence, /^Your Men's Run Tight in black is sold out/)
})

t('collabs, seasonal runs, multipacks and merch are never the example', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    { title: 'Kofuzi X PATH Cap', variants: [v(false)] },
    { title: 'SEASONAL FLAVOR: Mango Whey', variants: [v(false)] },
    { title: 'Grid Knit Socks - 2 Pack', variants: [v(false)] },
    { title: 'Red Promix Frother', variants: [v(false)] },
    { title: 'Graves Short', variants: [v(false)] },
    ...Array.from({ length: 40 }, (_, i) => ({ title: `In Stock ${i}`, variants: [v(true)] })),
  ]
  const f = catalogFinding('x.com', products)!
  assert.deepEqual(f.data.examples, ['Graves Short'])
})

t('a store with most of its catalog out gets no finding (deliberate or a data quirk)', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    ...Array.from({ length: 70 }, (_, i) => ({ title: `Hoodie ${i}`, variants: [v(false), v(true)] })),
    ...Array.from({ length: 30 }, (_, i) => ({ title: `Tee ${i}`, variants: [v(true), v(true)] })),
  ]
  assert.equal(catalogFinding('x.com', products), null)
})

t('the share cap applies to the quoted kind: a 23% sold-out fact survives many size gaps (Bandit, 2026-12-06)', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    ...Array.from({ length: 23 }, (_, i) => ({ title: `Run Tight ${i}`, variants: [v(false), v(false)] })),
    ...Array.from({ length: 50 }, (_, i) => ({ title: `Jacket ${i}`, variants: [v(false), v(true)] })),
    ...Array.from({ length: 27 }, (_, i) => ({ title: `Tee ${i}`, variants: [v(true), v(true)] })),
  ]
  assert.equal(catalogFinding('x.com', products)?.kind, 'sold_out')
})

t('an example must start with a letter ("~ 5x Berberine" is skipped)', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    { title: '~ 5x Berberine Enhanced', variants: [v(false)] },
    { title: 'Brain Complex', variants: [v(false)] },
    ...Array.from({ length: 4 }, (_, i) => ({ title: `Other ${i}`, variants: [v(false)] })),
    ...Array.from({ length: 40 }, (_, i) => ({ title: `In Stock ${i}`, variants: [v(true)] })),
  ]
  assert.match(catalogFinding('x.com', products)!.sentence, /^Your Brain Complex is sold out/)
})

t('variant counts come from the product named, even when two titles clean to the same name (code review 2026-12-06)', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const products = [
    // Sorted first (7 of 8 out), so it is the one quoted; its twin "Tee (Men)" has 1 of 2 out.
    { title: 'Tee (Women)', variants: [...Array(7).fill(0).map(() => v(false)), v(true)] },
    { title: 'Tee (Men)', variants: [v(false), v(true)] },
    ...Array.from({ length: 10 }, (_, i) => ({ title: `Short ${i}`, variants: [v(false), v(true), v(true)] })),
    ...Array.from({ length: 50 }, (_, i) => ({ title: `Stock ${i}`, variants: [v(true), v(true)] })),
  ]
  assert.match(catalogFinding('x.com', products)!.sentence, /^Your Tee is sold out in 7 of 8 options, and \d+ other products are partly sold out too\.$/)
})

t('the unit is named only when exactly one option varies (12-07: most apparel variants are size x color x length)', () => {
  const o = (name: string, n: number) => ({ name, values: Array.from({ length: n }, (_, i) => `${name}${i}`) })
  const p = (options: { name: string; values: string[] }[]) => ({ title: 'X', variants: [], options })
  assert.equal(variantUnit(p([o('Size', 6)])), 'sizes')
  assert.equal(variantUnit(p([o('Color', 1), o('Size', 6)])), 'sizes') // one color: only size varies
  assert.equal(variantUnit(p([o('Color', 3), o('Size', 6)])), 'options') // combinations: never "sizes"
  assert.equal(variantUnit(p([o('Color', 1), o('Size', 6), o('Length', 2)])), 'options') // WOLACO-style
  assert.equal(variantUnit(p([o('Flavor', 4)])), 'flavors')
  assert.equal(variantUnit(p([o('Waist Size', 8)])), 'sizes')
  assert.equal(variantUnit(p([o('Denominations', 4)])), 'options')
  assert.equal(variantUnit({ title: 'X', variants: [] }), 'options') // no options data (test fixtures)
})

t('singular names ending in s get "is"; dashes never reach an example', () => {
  const v = (available: boolean) => ({ available, price: '30.00' })
  const store = (title: string) => [
    { title, variants: [v(false)] },
    ...Array.from({ length: 5 }, (_, i) => ({ title: `Other ${i}`, variants: [v(false)] })),
    ...Array.from({ length: 40 }, (_, i) => ({ title: `In Stock ${i}`, variants: [v(true)] })),
  ]
  assert.match(catalogFinding('x.com', store('Waxed Canvas'))!.sentence, /^Your Waxed Canvas is sold out/)
  assert.match(catalogFinding('x.com', store('Trail Runner — Black'))!.sentence, /^Your Other 0 is sold out/)
})

console.log(`${n} tests passed`)
