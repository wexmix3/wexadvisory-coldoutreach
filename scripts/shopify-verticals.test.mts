// Tests for lib/shopify-verticals.ts, built from the stores rejected by hand on 2026-12-06. Run: node scripts/shopify-verticals.test.mts
import assert from 'node:assert/strict'
import { catalogFinding } from '../lib/catalog-finding.ts'
import { isCore, offSeason, ownBrandShare, verticalOf, verticalShare, industryFor } from '../lib/shopify-verticals.ts'

let n = 0
const t = (name: string, fn: () => void) => { fn(); n++; console.log('ok', name) }
const v = (available: boolean) => ({ available, price: '30.00' })
const p = (title: string, extra: Record<string, unknown> = {}, available = true) => ({ title, variants: [v(available)], ...extra })

t('category round-trips through prospects.industry; old rows have none', () => {
  assert.equal(verticalOf(industryFor('nutrition')), 'nutrition')
  assert.equal(verticalOf('E-commerce (Shopify)'), null)
  assert.equal(verticalOf(null), null)
  assert.equal(verticalOf('E-commerce (Shopify): guitars'), null)
})

t('wrong store: a guitar shop found under a nutrition brand name fails the category check (Harmony)', () => {
  const guitars = Array.from({ length: 40 }, (_, i) => p(`Stella Parlor Acoustic Guitar ${i}`, { product_type: 'Guitars' }))
  assert.ok(verticalShare(guitars, 'nutrition') < 0.3)
  const whey = Array.from({ length: 40 }, (_, i) => p(`Grass-Fed Whey Protein ${i}`))
  assert.ok(verticalShare(whey, 'nutrition') > 0.9)
})

t('reseller: mostly other brands as vendor (Pure Nutrition selling Joyride)', () => {
  const resold = [...Array.from({ length: 30 }, () => p('Brain Rot PreWorkout', { vendor: 'Joyride Supps' })), ...Array.from({ length: 5 }, () => p('Pure Tee', { vendor: 'Pure Nutrition' }))]
  assert.ok(ownBrandShare(resold, 'Pure Nutrition', 'purenutrition.shop') < 0.5)
  const own = Array.from({ length: 30 }, () => p('Lola Hybrid Top', { vendor: 'REVLY' }))
  assert.ok(ownBrandShare(own, 'REVLY', 'revlysport.com') > 0.9)
  const blank = Array.from({ length: 30 }, () => p('Lola Hybrid Top', { vendor: '' }))
  assert.equal(ownBrandShare(blank, 'REVLY', 'revlysport.com'), 1)
})

t('swimwear is out of season in December, in season in June; ski the other way', () => {
  const swim = Array.from({ length: 30 }, (_, i) => p(`Thea Low Back One Piece ${i}`))
  assert.equal(offSeason(swim, 12), true)
  assert.equal(offSeason(swim, 6), false)
  const ski = Array.from({ length: 30 }, (_, i) => p(`Ridge Ski Jacket ${i}`))
  assert.equal(offSeason(ski, 12), false)
  assert.equal(offSeason(ski, 7), true)
})

t('a supplement brand never has its hoodie quoted (Evogen); its real product is', () => {
  const products = [
    p('Next Gen Essentials Hoodie', {}, false),
    p('Evogen EVP Pre-Workout Powder', {}, false),
    ...Array.from({ length: 5 }, (_, i) => p(`Whey Isolate ${i}`, {}, false)),
    ...Array.from({ length: 40 }, (_, i) => p(`Creatine ${i}`)),
  ]
  const f = catalogFinding('x.com', products, { isCore: isCore('nutrition') })!
  assert.match(f.sentence, /^Your Evogen EVP Pre-Workout Powder is sold out/)
  const merchOnly = [p('Next Gen Essentials Hoodie', {}, false), ...Array.from({ length: 5 }, (_, i) => p(`Logo Tee ${i}`, {}, false)), ...Array.from({ length: 40 }, (_, i) => p(`Creatine ${i}`))]
  assert.equal(catalogFinding('x.com', merchOnly, { isCore: isCore('nutrition') }), null)
})

t('holiday and bracketed names are never the example', () => {
  const products = [
    p('Premium Running Socks Spider Web', {}, false),
    p('Shiner Sticks Crop Top [Black | Grey | Pink]', {}, false),
    p('Canon Long Sleeve Top', {}, false),
    ...Array.from({ length: 4 }, (_, i) => p(`Other ${i}`, {}, false)),
    ...Array.from({ length: 40 }, (_, i) => p(`Stock ${i}`)),
  ]
  assert.match(catalogFinding('x.com', products)!.sentence, /^Your Canon Long Sleeve Top is sold out/)
})

console.log(`${n} tests passed`)
