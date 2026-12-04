// Tests for lib/catalog-finding.ts against real catalogs captured 2026-12-03 (scripts/capture-catalog-fixture.mjs).
// Asserts structure and invariants, never exact sentences. Run: node scripts/catalog-finding.test.mts
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { catalogFinding, tidyTitle, type CatalogProduct } from '../lib/catalog-finding.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const load = (d: string) => JSON.parse(fs.readFileSync(new URL(`./fixtures/catalog/${d}.json`, import.meta.url), 'utf8')) as { domain: string; products: CatalogProduct[] }

const expected: Record<string, 'sold_out' | 'sizes_out' | null> = {
  'chunks.shop': 'sold_out', // 51 of 224 fully sold out
  'nopalera.co': 'sold_out', // 11 of 73, but most are bundles: example must not be one
  'birddogs.com': 'sizes_out', // 8 sold out (3%) is too few; 186 with a size out
  'belynkey.com': 'sizes_out', // 5 sold out (2%); 95 with a size out
  'ameandlulu.com': null, // 6% sold out, 3% sizes out: nothing worth an email (ChatGPT fallback case)
}

for (const [domain, kind] of Object.entries(expected)) {
  t(`${domain}: ${kind ?? 'no finding'}`, () => {
    const f = catalogFinding(domain, load(domain).products)
    assert.equal(f?.kind ?? null, kind)
    if (!f) return
    assert.ok(f.sentence.includes(domain), 'names the store')
    assert.ok(f.data.examples.length >= 1, 'has an example product')
    for (const ex of f.data.examples) {
      assert.ok(f.sentence.includes(`"${ex}"`), 'example quoted in the sentence')
      assert.doesNotMatch(ex, /gift|sample|bundle|duo|trio|set\b/i, 'example is a real product, not a gift card or bundle')
    }
    const counted = f.kind === 'sold_out' ? f.data.soldOut : f.data.sizesOut
    assert.ok(f.sentence.startsWith(`${counted} of the ${f.data.total} products`), 'numbers in the sentence match the data')
    assert.ok(f.sentence.length < 220, 'one readable sentence')
    assert.doesNotMatch(f.sentence, /\{\{|undefined|null|NaN/)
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

console.log(`${n} tests passed`)
