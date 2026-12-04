// Saves a trimmed copy of a Shopify store's public catalog (/products.json) as a test fixture.
// Run: node scripts/capture-catalog-fixture.mjs <domain> [<domain> ...]
import fs from 'node:fs'
for (const domain of process.argv.slice(2)) {
  const products = []
  for (let page = 1; page <= 8; page++) {
    const res = await fetch(`https://${domain}/products.json?limit=250&page=${page}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) })
    if (!res.ok) throw new Error(`${domain}: HTTP ${res.status}`)
    const { products: batch } = await res.json()
    products.push(...batch.map((p) => ({ title: p.title, product_type: p.product_type, variants: p.variants.map((v) => ({ title: v.title, available: v.available, price: v.price })) })))
    if (batch.length < 250) break
  }
  const file = `scripts/fixtures/catalog/${domain}.json`
  fs.writeFileSync(file, JSON.stringify({ domain, captured: new Date().toISOString().slice(0, 10), products }))
  console.log(file, products.length, 'products')
}
