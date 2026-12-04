// Reveals founder emails (Apollo people/match via Firecrawl, ~30 credits each) for picked candidates and writes a
// CSV for scripts/import-shopify-brands.mjs. SPENDS CREDITS: needs Max's OK on the count first.
//   node scripts/reveal-founders.mjs .env.local picks.local.json out.local.csv [--floor 430]
// picks.local.json: [{ "brand": "Clean brand name", "domain": "store.com", "person_id": "<apollo id>" }]
// (person_id comes from scripts/prospect-shopify-batch.mts output). Emails on a domain other than the store's are
// left out of the CSV and listed, so a human decides (a parent company can be fine; a different business is not).
// Stops when credits would fall below --floor (default keeps 400 for competitor-analysis + one reveal).
import fs from 'node:fs'

const [envFile, picksFile, outFile, ...rest] = process.argv.slice(2)
if (!outFile) { console.error('usage: node scripts/reveal-founders.mjs .env.local picks.local.json out.local.csv [--floor N]'); process.exit(2) }
const floor = Number(rest[rest.indexOf('--floor') + 1] ?? 430) || 430
const key = fs.readFileSync(envFile, 'utf8').split(/\r?\n/).find((l) => l.startsWith('FIRECRAWL_API_KEY='))?.split('=').slice(1).join('=').trim()
if (!key) { console.error('FIRECRAWL_API_KEY missing (scripts/set-firecrawl-key.ps1)'); process.exit(2) }
const picks = JSON.parse(fs.readFileSync(picksFile, 'utf8'))
const credits = async () => (await (await fetch('https://api.firecrawl.dev/v2/team/credit-usage', { headers: { Authorization: `Bearer ${key}` } })).json()).data?.remainingCredits
const cell = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`
const rows = [['business_name', 'contact_name', 'email', 'website', 'title']]
const held = []
const start = await credits()
console.log('credits before', start)
for (const [i, { brand, domain, person_id }] of picks.entries()) {
  if (i) await new Promise((r) => setTimeout(r, 8000)) // free plan: about 10 requests a minute
  const left = await credits()
  if (left < floor) { console.log(`STOP: ${left} credits left, floor ${floor}`); break }
  const r = await fetch('https://api.firecrawl.dev/v2/scrape', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ alexandria: [{ provider: 'apollo', capability: 'people/match', options: { id: person_id } }] }) })
  const j = await r.json().catch(() => null)
  const a = j?.data?.alexandria?.[0]
  if (!a || a.error || !j.success) { console.log(`${brand}: FAILED ${JSON.stringify(a?.error ?? j).slice(0, 160)}`); continue }
  const p = a.data?.person ?? a.data ?? {}
  const email = p.email ?? ''
  const ed = email.split('@')[1]?.toLowerCase() ?? ''
  const onDomain = ed && (ed === domain || ed.endsWith(`.${domain}`))
  const name = `${p.first_name ?? ''} ${p.last_name ?? ''}`.trim()
  console.log(`${brand}: ${p.first_name ?? '?'} ${(p.last_name ?? '?')[0]}. | ${p.title ?? '?'} | ${email ? (onDomain ? 'on store domain' : `OTHER DOMAIN ${ed}`) : 'NO EMAIL'} | ${p.email_status ?? '?'}`)
  if (!email) continue
  if (onDomain) rows.push([brand, name, email, `https://${domain}`, p.title ?? ''])
  else held.push({ brand, domain, name, email_domain: ed, title: p.title })
}
fs.writeFileSync(outFile, rows.map((r) => r.map(cell).join(',')).join('\n') + '\n')
if (held.length) fs.writeFileSync(outFile.replace(/\.csv$/, '.held.json'), JSON.stringify(held, null, 1))
console.log(`${rows.length - 1} to import -> ${outFile}; ${held.length} held for a human look; credits after ${await credits()} (start ${start})`)
