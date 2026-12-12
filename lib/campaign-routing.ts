// Which template a prospect may get, and which first emails are ready. Pure (no imports) so
// scripts/campaign-routing.test.mts runs it with plain node.
//
// A prospect in a routed campaign only ever gets that campaign's templates, and its first email waits for a fresh
// finding. Every other prospect, including hand-sent ones labelled 'SEO pitch', 'Weekly Money Report' etc.
// (migration 027), is treated as generic and gets only the generic (campaign NULL) templates, exactly as before.

// Shopify-brand cold email: each first email quotes the brand's own public catalog (lib/catalog-finding.ts).
// Max, 2026-12-03: e-com first.
export const SHOPIFY_CAMPAIGN = 'Shopify brands'
// 5-15 person service firms with an open admin/bookkeeper job posting; each first email quotes the posting
// (lib/job-posting.ts). Offer: one tool on their own work, free, in 7 days. Max, 2026-12-11 (aios CLAUDE APPS GO).
export const HIRING_CAMPAIGN = 'Hiring service firms'
// Campaigns that have their own templates. Add one here only together with its templates.
export const ROUTED_CAMPAIGNS: ReadonlySet<string> = new Set([SHOPIFY_CAMPAIGN, HIRING_CAMPAIGN])

// The generic sequence (campaign NULL: v7/v9/v10 and their follow-ups) is OFF. Max, 2026-12-05, after the 1836 Property
// Management email: "you get one shot with cold emails - they need to be perfect with 0 room for error". Generic
// prospects get no first email and no follow-up until a generic rewrite passes aios context/cold-email-standard.md.
export const GENERIC_SENDING = false

/** May this prospect get any automated email right now? */
export const sendingAllowed = (p: HasCampaign) => GENERIC_SENDING || routedCampaign(p) !== null

type HasCampaign = { campaign?: string | null }
type Ready = HasCampaign & { finding?: string | null; finding_checked_at?: string | null }

// A finding is re-checked daily (lib/catalog-fetch.ts); one older than this is not quoted.
export const FINDING_MAX_AGE_HOURS = 20
const SEND_MAX_AGE_HOURS = 26 // a little slack over the re-check age for a late cron

/** The campaign that decides routing: a routed campaign, or null (generic). */
export const routedCampaign = (x: HasCampaign): string | null => (x.campaign && ROUTED_CAMPAIGNS.has(x.campaign) ? x.campaign : null)

/** Templates match on the raw template label: a template for an unrouted label is never drawn by anyone. */
export const templateFits = (t: HasCampaign, p: HasCampaign) => (t.campaign ?? null) === routedCampaign(p)

export function initialReady(p: Ready, now = Date.now()): boolean {
  if (!routedCampaign(p)) return true
  if (!p.finding?.trim() || !p.finding_checked_at) return false
  return now - new Date(p.finding_checked_at).getTime() <= SEND_MAX_AGE_HOURS * 3600_000
}

/** Routed-campaign prospects take the first-email slots first; the generic sequence fills what is left (keeps the sender warm). */
export function orderInitial<T extends HasCampaign>(ps: T[]): T[] {
  return [...ps.filter((p) => routedCampaign(p)), ...ps.filter((p) => !routedCampaign(p))]
}
