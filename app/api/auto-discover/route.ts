import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { discoverProspects, PlacesQuotaExceededError } from '@/lib/discovery'
import { US_CITIES, PROSPECT_CATEGORIES, TOP_CATEGORIES, CATEGORY_WEIGHTS } from '@/lib/constants'
import { triggerMapsScraperFallback } from '@/lib/maps-scraper-fallback'
import { knownPlaceIdsFrom } from '@/lib/known-places'
import { GENERIC_SENDING } from '@/lib/campaign-routing'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

// Hard ceiling on paid-lookup spend (Google Places + Hunter.io) per calendar
// month. Each cron run costs ~1 Places search, up to ~20 Haiku fit-scoring calls
// (about $0.07) and at most HUNTER_LOOKUPS_PER_RUN Hunter domain searches (see
// lib/discovery.ts). 300 prospects/month keeps discovery well under the $25/mo overall
// automation ceiling even before Hunter's own account quota kicks in — this
// guards against a future scheduling change (e.g. hourly instead of daily)
// silently multiplying spend with no one noticing until the Hunter bill lands.
const MAX_MONTHLY_DISCOVERY_ADDS = 300

async function monthlyDiscoveryAddsExceeded(sb: ReturnType<typeof getSupabaseAdmin>): Promise<boolean> {
  const monthStart = new Date()
  monthStart.setUTCDate(1)
  monthStart.setUTCHours(0, 0, 0, 0)

  const { count, error } = await sb
    .from('prospects')
    .select('id', { count: 'exact', head: true })
    .gte('created_at', monthStart.toISOString())
  if (error) {
    // Fail open on a query error — an unenforceable cap must not take down
    // discovery entirely, same posture as the quota-exceeded fallback below.
    console.error('auto-discover: monthly cap check failed:', error.message)
    return false
  }
  return (count ?? 0) >= MAX_MONTHLY_DISCOVERY_ADDS
}

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  return req.headers.get('authorization') === `Bearer ${secret}`
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!
}

// Weighted pick — proven-click categories (CATEGORY_WEIGHTS) come up more often,
// but every category in the pool can still be picked. Nothing is ever excluded.
function pickWeighted(pool: string[], weights: Record<string, number>): string {
  const total = pool.reduce((sum, c) => sum + (weights[c] ?? 1), 0)
  let r = Math.random() * total
  for (const c of pool) {
    r -= weights[c] ?? 1
    if (r <= 0) return c
  }
  return pool[pool.length - 1]!
}

// One category per run, so weights alone are noisy: coworking went all of
// September without being drawn despite a 3x weight. Mondays always run it,
// since 25N is the one live case study (2026-09-28).
const FIXED_DAY_CATEGORY: Record<number, string> = { 1: 'Coworking spaces' }

function pickCategory(): string {
  const fixed = FIXED_DAY_CATEGORY[new Date().getUTCDay()]
  if (fixed) return fixed
  const useTop = Math.random() < 0.7
  if (useTop) return pickWeighted(TOP_CATEGORIES, CATEGORY_WEIGHTS)
  return pick(PROSPECT_CATEGORIES)
}

export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  // Generic campaign is off (lib/campaign-routing.ts GENERIC_SENDING, Max 2026-12-05/06): don't spend Hunter, Firecrawl,
  // Places or Claude on prospects that will never be emailed. Flip GENERIC_SENDING to switch this job back on.
  if (!GENERIC_SENDING) return NextResponse.json({ skipped: 'generic campaign off (GENERIC_SENDING=false)' })

  const sbCap = getSupabaseAdmin()
  // The insert below writes review_signal (migration 025). Without the column every insert
  // fails, but only after Places, Haiku and Hunter lookups are spent, so check first.
  const { error: schemaErr } = await sbCap.from('prospects').select('review_signal, review_signal_date').limit(0)
  if (schemaErr) {
    console.error('auto-discover: prospects.review_signal missing (apply migration 025):', schemaErr.message)
    return NextResponse.json({ error: `prospects.review_signal missing, apply migration 025: ${schemaErr.message}` }, { status: 500 })
  }
  if (await monthlyDiscoveryAddsExceeded(sbCap)) {
    return NextResponse.json({
      skipped: true,
      reason: `Monthly discovery cap reached (${MAX_MONTHLY_DISCOVERY_ADDS} prospects added this calendar month) — pausing paid lookups until next month.`,
    })
  }

  const city = pick(US_CITIES)
  const category = pickCategory()

  let prospects: Awaited<ReturnType<typeof discoverProspects>>['prospects'] = []
  let unresolved: Awaited<ReturnType<typeof discoverProspects>>['unresolved'] = []
  let placesFound = 0
  let funnel = { withWebsite: 0, alreadyKnown: 0, scored: 0, scoringFailed: 0, belowFit: 0, reviewSignals: 0, lookedUp: 0, hunterQuotaExhausted: false }

  try {
    const result = await discoverProspects(city, category, { knownPlaceIds: knownPlaceIdsFrom(sbCap) })
    prospects = result.prospects
    unresolved = result.unresolved
    placesFound = result.placesFound
    funnel = {
      withWebsite: result.withWebsite,
      alreadyKnown: result.alreadyKnown,
      scored: result.scored,
      scoringFailed: result.scoringFailed,
      belowFit: result.belowFit,
      reviewSignals: result.reviewSignals,
      lookedUp: result.lookedUp,
      hunterQuotaExhausted: result.hunterQuotaExhausted,
    }
  } catch (err) {
    if (err instanceof PlacesQuotaExceededError) {
      const dispatched = await triggerMapsScraperFallback(city, category)
      return NextResponse.json({
        error: err.message,
        city,
        category,
        fallbackDispatched: dispatched,
      }, { status: dispatched ? 202 : 500 })
    }
    return NextResponse.json({
      error: err instanceof Error ? err.message : 'Discovery failed',
      city,
      category,
    }, { status: 500 })
  }

  if (prospects.length === 0) {
    return NextResponse.json({ city, category, added: 0, skipped: 0, placesFound, ...funnel, unresolvedNoEmail: unresolved.length })
  }

  const sb = getSupabaseAdmin()

  // Check which emails already exist
  const emails = prospects.map(p => p.email)
  const { data: existing } = await sb.from('prospects').select('email').in('email', emails)
  const existingEmails = new Set((existing ?? []).map((r: { email: string }) => r.email))

  const newProspects = prospects.filter(p => !existingEmails.has(p.email))

  let added = 0
  const insertErrors: string[] = []
  for (const p of newProspects) {
    const { error } = await sb.from('prospects').insert({
      business_name: p.business_name,
      contact_name: p.contact_name,
      email: p.email,
      website: p.website,
      industry: p.industry,
      city: p.city,
      state: p.state,
      google_place_id: p.google_place_id || null,
      hunter_confidence: p.hunter_confidence,
      status: 'queued',
      fit_score: p.fit_score,
      custom_intro: p.custom_intro,
      pain_signal: p.pain_signal,
      // Columns added by migration 025, which must be applied before this deploys.
      review_signal: p.review_signal,
      review_signal_date: p.review_signal_date,
      enrichment_status: 'done',
      enriched_at: new Date().toISOString(),
    })
    if (error) insertErrors.push(`${p.email}: ${error.message}`)
    else added++
  }

  // A Hunter lookup was spent on each of these. If none could be stored the run
  // failed, and it has to show as failed rather than as a quiet "added: 0".
  if (newProspects.length > 0 && added === 0) {
    console.error('auto-discover: every insert failed:', insertErrors.join(' | '))
    return NextResponse.json({ error: 'Every prospect insert failed', city, category, placesFound, ...funnel, insertErrors }, { status: 500 })
  }

  return NextResponse.json({
    city,
    category,
    placesFound,
    ...funnel,
    added,
    insertErrors: insertErrors.length ? insertErrors : undefined,
    skipped: prospects.length - newProspects.length,
    // Businesses Hunter found no named contact for (not a quota issue — genuinely
    // nothing there). Previously dropped with zero trace. Not written to `prospects`
    // (email is required there) — surfaced here so they're visible in cron run logs
    // instead of vanishing. Durable storage (own table/column, or a different sink
    // like a LinkedIn-outreach queue) is a deliberate follow-up, not done here —
    // it's a schema/external-DB decision, not a code fix.
    unresolvedNoEmail: unresolved.length,
    unresolved: unresolved.slice(0, 20),
  })
}
