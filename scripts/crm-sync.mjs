// "CRM SYNC": run the Notion CRM sync on the deployed app (lib/notion-crm-sync.ts) and print what changed.
// The weekday daily-status email runs the same sync; use this for an on-demand run or a dry run.
//   node scripts/crm-sync.mjs --dry     shows what would change, writes nothing
//   node scripts/crm-sync.mjs           writes
// Exits non-zero on any error. Don't run it while the 18:30 UTC daily-status job is running (two overlapping
// runs could both create the same new row).
import fs from 'fs'

const args = process.argv.slice(2)
const DRY = args.includes('--dry')
const BASE = args.includes('--base') ? args[args.indexOf('--base') + 1] : 'https://outreach-tool-inky.vercel.app'
const env = Object.fromEntries(
  fs.readFileSync(new URL('../.env.local', import.meta.url), 'utf8')
    .split(/\r?\n/).filter(l => l.includes('=') && !l.startsWith('#'))
    .map(l => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1).replace(/^"|"$/g, '')] }),
)
if (!env.CRON_SECRET) throw new Error('CRON_SECRET missing from .env.local')

const res = await fetch(`${BASE}/api/crm-sync${DRY ? '?apply=0' : ''}`, { headers: { Authorization: `Bearer ${env.CRON_SECRET}` } })
const body = await res.json().catch(() => ({}))
if (!res.ok) { console.error(`crm-sync failed: ${res.status} ${body.error ?? JSON.stringify(body)}`); process.exit(1) }
console.log(body.summary)
for (const u of body.updated ?? []) console.log(`  updated: ${u}`)
