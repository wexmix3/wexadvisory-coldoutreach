import type { SupabaseClient } from '@supabase/supabase-js'
import { FINDING_MAX_AGE_HOURS, HIRING_CAMPAIGN } from './campaign-routing'
import { parsePosting, postingProblem, type PostingData } from './job-posting'

// LinkedIn answers 429 after a handful of quick requests (seen 2026-12-11: 3 of 6 at 15s spacing from one IP; from
// Vercel 2026-12-12 only 1 of 4 at 10s spacing got through), and Firecrawl does not scrape LinkedIn. So each run checks
// just 2 prospects, once an hour 00:00-13:00 UTC on weekdays, before send-scheduled at 14:00: 14 daily cron entries
// in vercel.json, because the Vercel Hobby plan allows each cron only once a day (a */20 schedule fails the deploy). A rate-limited check is not stamped, so the next run retries it; one never
// confirmed simply does not send that day. The sender's cap is 3-6 first emails a day across campaigns.
const PER_RUN = 2
const SPACING_MS = 10_000

export type HiringRunResult = { checked: number; open: number; held: number; errors: string[]; stoppedEarly: boolean }

async function fetchPosting(jobId: string) {
  return fetch(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${jobId}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'text/html' },
    signal: AbortSignal.timeout(10_000),
    cache: 'no-store',
  })
}

/**
 * Re-checks each queued "Hiring service firms" prospect's job posting, oldest attempt first. Still open and still
 * listing the quoted duties: finding_checked_at = now, so the first email may go. Closed, gone or changed: the
 * prospect is held with the reason in notes (never sent a stale fact). 429/5xx/timeouts change nothing and are not
 * stamped, so the next run retries; the old check ages out after FINDING_MAX_AGE_HOURS and the email waits.
 */
export async function runHiringFindings(sb: SupabaseClient, opts: { limit?: number; spacingMs?: number; budgetMs?: number } = {}): Promise<HiringRunResult> {
  const t0 = Date.now()
  const budget = opts.budgetMs ?? 55_000
  const staleBefore = new Date(Date.now() - FINDING_MAX_AGE_HOURS * 3600_000).toISOString()
  const { data, error } = await sb.from('prospects').select('id, business_name, finding_data, notes')
    .eq('campaign', HIRING_CAMPAIGN).eq('status', 'queued').is('initial_sent_at', null)
    .or(`finding_attempted_at.is.null,finding_attempted_at.lt.${staleBefore}`)
    .order('finding_attempted_at', { ascending: true, nullsFirst: true })
    .order('fit_score', { ascending: false, nullsFirst: false })
    .limit(opts.limit ?? PER_RUN)
  if (error) throw new Error(`hiring-findings query failed: ${error.message}`)

  const r: HiringRunResult = { checked: 0, open: 0, held: 0, errors: [], stoppedEarly: false }
  for (const [i, p] of (data ?? []).entries()) {
    if (i > 0) await new Promise((res) => setTimeout(res, opts.spacingMs ?? SPACING_MS))
    if (Date.now() - t0 > budget - 12_000) { r.stoppedEarly = true; break }
    const now = new Date().toISOString()
    const pd = p.finding_data as PostingData | null
    let update: Record<string, unknown> = {}
    try {
      if (!pd?.job_id) throw new Error('no job_id in finding_data')
      const res = await fetchPosting(pd.job_id)
      // 404/410: LinkedIn removed the posting.
      const problem = res.status === 404 || res.status === 410 ? 'posting removed'
        : res.ok ? postingProblem(parsePosting(await res.text()), pd) : null
      if (!res.ok && !problem) throw new Error(`HTTP ${res.status}`)
      if (problem) {
        update = { status: 'held', finding_kind: 'posting_gone', notes: `${(p.notes ?? '').trim()}\n${now.slice(0, 10)} held by posting re-check: ${problem}`.trim() }
        r.held++
      } else {
        update = { finding_kind: 'job_posting', finding_checked_at: now }
        r.open++
      }
      r.checked++
    } catch (err) {
      r.errors.push(`${p.business_name}: ${err instanceof Error ? err.message : 'Unknown'}`)
      continue
    }
    const { error: uErr } = await sb.from('prospects').update({ ...update, finding_attempted_at: now }).eq('id', p.id)
    if (uErr) throw new Error(`hiring-findings write failed for ${p.business_name}: ${uErr.message}`)
  }
  return r
}

/** A run where nothing could be checked, or most checks errored, is a failure (LinkedIn blocking us looks like this). */
export const hiringRunFailed = (r: Pick<HiringRunResult, 'checked' | 'errors'>) =>
  (r.checked === 0 && r.errors.length > 0) || r.errors.length > r.checked
