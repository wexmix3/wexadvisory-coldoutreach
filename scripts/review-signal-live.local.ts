// Live check of the review signal through the real Haiku enrichment call (B-312).
// Uses the fixture's real reviews and the real websites; no database, Places or Hunter calls.
// Cost: one Haiku call per business (~$0.002 each). Run: npx tsx scripts/review-signal-live.local.ts
import fs from 'fs'
import path from 'path'
import Anthropic from '@anthropic-ai/sdk'
import { enrichProspect } from '../lib/enrichment'
import { pickComplaintReviews, type PlaceReview } from '../lib/reviews'

for (const line of fs.readFileSync('.env.local', 'utf8').split(/\r?\n/)) {
  const m = line.match(/^ANTHROPIC_API_KEY=(.*)$/)
  if (m) process.env.ANTHROPIC_API_KEY = m[1].trim().replace(/^"|"$/g, '')
}
const fixture: { name: string; reviews: PlaceReview[] }[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'places-reviews-2026-11-23.json'), 'utf8'),
)
const NOW = new Date('2026-11-23T12:00:00Z')
const cases = [
  { name: 'Humanitary Medical Center Tampa', website: 'https://www.humanitarymc.com/locations/location-tampa', industry: 'Healthcare clinics', city: 'Tampa', state: 'FL', expectSignal: true },
  { name: 'Whole Property Management', website: 'https://wholepm.com/', industry: 'Property management companies', city: 'Denver', state: 'CO', expectSignal: false },
  { name: 'Keyrenter Property Management Denver', website: 'https://keyrenterdenver.com/', industry: 'Property management companies', city: 'Denver', state: 'CO', expectSignal: null },
]

async function main() {
  const client = new Anthropic({ timeout: 30_000, maxRetries: 0 })
  let bad = 0
  for (const c of cases) {
    const reviews = pickComplaintReviews(fixture.find(p => p.name === c.name)!.reviews, NOW)
    const r = await enrichProspect(client, { id: c.name, business_name: c.name, industry: c.industry, city: c.city, state: c.state, website: c.website, complaint_reviews: reviews })
    if (!r) { console.log(`FAIL ${c.name}: enrichment returned null (model error or quality gate)`); bad++; continue }
    const has = !!r.review_signal
    const ok = c.expectSignal === null || has === c.expectSignal
    if (!ok) bad++
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.name}: ${reviews.length} complaint reviews shown | fit ${r.fit_score} | signal ${JSON.stringify(r.review_signal)} | pain "${r.pain_signal}"`)
  }
  process.exit(bad ? 1 : 0)
}
main().catch(e => { console.error('FAILED', e.message); process.exit(1) })
