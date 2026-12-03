// The "yes" reply for the Shopify brands campaign: the current sold-out list for one store, as plain text to paste
// into Max's Gmail reply. Run: node scripts/sold-out-list.mts <domain>
import { catalogFinding, tidyTitle, type CatalogProduct } from '../lib/catalog-finding.ts'

const domain = process.argv[2]
if (!domain) { console.error('usage: node scripts/sold-out-list.mts <domain>'); process.exit(2) }
const products: CatalogProduct[] = []
for (let page = 1; page <= 8; page++) {
  const res = await fetch(`https://${domain}/products.json?limit=250&page=${page}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) })
  if (!res.ok) throw new Error(`${domain}: HTTP ${res.status}`)
  const batch = (await res.json()).products as CatalogProduct[]
  products.push(...batch)
  if (batch.length < 250) break
}
const real = products.filter((p) => !/gift ?card|gift ?certificate|sample|insert/i.test(`${p.title} ${p.product_type ?? ''}`) && p.variants.some((v) => Number(v.price) > 0))
const soldOut = real.filter((p) => p.variants.every((v) => !v.available))
const partly = real.filter((p) => p.variants.length > 1 && p.variants.some((v) => !v.available) && p.variants.some((v) => v.available))
const day = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric' })

console.log(`Sold out on ${domain} as of ${day} (from the store's public catalog):\n`)
console.log(`Fully sold out (${soldOut.length}):`)
for (const p of soldOut) console.log(`- ${tidyTitle(p.title)}`)
console.log(`\nSome sizes or options sold out (${partly.length}):`)
for (const p of partly) console.log(`- ${tidyTitle(p.title)}: ${p.variants.filter((v) => !v.available).map((v) => v.title).join(', ')}`)
console.log(`\n(${real.length} products checked. The finding the first email quoted: ${catalogFinding(domain, products)?.sentence ?? 'none today'})`)
