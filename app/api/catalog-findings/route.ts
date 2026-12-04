import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { runCatalogFindings, runFailed } from '@/lib/catalog-fetch'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  if (!secret) return true
  return req.headers.get('authorization') === `Bearer ${secret}`
}

// Daily, an hour before send-scheduled: a fresh store-catalog finding for each queued Shopify-campaign prospect.
// Free (public /products.json). Answers 500 when every store, or most of a batch, errored, so a broken run never
// reads as "nothing to do".
export async function GET(req: NextRequest) {
  if (!isAuthorized(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  try {
    const r = await runCatalogFindings(getSupabaseAdmin())
    return NextResponse.json(r, { status: runFailed(r) ? 500 : 200 })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Unknown' }, { status: 500 })
  }
}
