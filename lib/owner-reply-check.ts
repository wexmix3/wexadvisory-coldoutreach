import { SupabaseClient } from '@supabase/supabase-js'
import { getGmailAccessToken } from '@/lib/dmarc/gmail-auth'
import { renderReportHtml, renderReportText, type Need, type Report, type Section } from '@/lib/report-email'

// Weekly readout of whether emailing named decision makers (owner-finder contacts) gets replies, against the other
// named contacts sent since the named-contact rule went live (2026-10-07). reply-scan records replies on the
// prospect row (replied_at, plus unsubscribed_at for opt-outs), so that is what is counted here. Whether a reply
// is genuinely interested is a human call: every non-opt-out reply is listed with its text so Max can judge.

const NAMED_RULE_START = '2026-10-07'
// Owner-finder contacts: the 2026-10-22/23 trials (notes cite B-180 / B-183) and the daily step's finds.
const OWNER_NOTE = /B-18[03]\b|\[owner-finder [\d-]+\] found/
const REAPPROACH_NOTE = /\[reapproach [\d-]+\] found/
// Imported from the Origami trial export (scripts/import-origami.local.mjs): its own row, so it never skews the others.
const ORIGAMI_NOTE = /\[origami [\d-]+\]/
export const DECISION_SAMPLE = 60

type Row = {
  id: string
  business_name: string
  contact_name: string | null
  email: string
  notes: string | null
  status: string
  initial_sent_at: string | null
  replied_at: string | null
  unsubscribed_at: string | null
  bounced_at: string | null
}

type Cohort = { label: string; sent: number; replied: number; optedOut: number; bounced: number; replies: Row[] }

function cohort(label: string, rows: Row[]): Cohort {
  const sent = rows.filter(r => r.initial_sent_at)
  const replied = sent.filter(r => r.replied_at)
  return {
    label,
    sent: sent.length,
    replied: replied.length,
    optedOut: replied.filter(r => r.unsubscribed_at).length,
    bounced: sent.filter(r => r.bounced_at || r.status === 'bounced').length,
    replies: replied.filter(r => !r.unsubscribed_at),
  }
}

const per100 = (n: number, d: number) => (d ? ((100 * n) / d).toFixed(1) : '-')

async function latestReplyText(token: string, email: string): Promise<string> {
  const q = encodeURIComponent(`from:${email} -in:sent newer_than:90d`)
  const list = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=${q}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!list.ok) throw new Error(`Gmail search failed for ${email}: ${list.status}`)
  const id = ((await list.json()) as { messages?: { id: string }[] }).messages?.[0]?.id
  if (!id) return '(reply recorded but not found in Gmail)'
  const msg = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!msg.ok) throw new Error(`Gmail read failed for ${email}: ${msg.status}`)
  // Gmail snippets arrive HTML-escaped; decode so the report renderer escapes exactly once.
  const snippet = ((await msg.json()) as { snippet?: string }).snippet ?? ''
  return snippet.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" }[e]!))
}

export type OwnerReplyReport = { subject: string; html: string; text: string; owner: Omit<Cohort, "replies">; reapproach: Omit<Cohort, "replies">; origami: Omit<Cohort, "replies">; other: Omit<Cohort, "replies"> }

export async function buildOwnerReplyReport(sb: SupabaseClient): Promise<OwnerReplyReport> {
  const { data, error } = await sb
    .from('prospects')
    .select('id, business_name, contact_name, email, notes, status, initial_sent_at, replied_at, unsubscribed_at, bounced_at')
    .not('contact_name', 'is', null)
    .neq('contact_name', '')
    .or(`initial_sent_at.gte.${NAMED_RULE_START},status.eq.queued`)
    .limit(5000)
  if (error) throw new Error(`Supabase read failed: ${error.message}`)
  const rows = (data ?? []) as Row[]
  const isOwner = (r: Row) => OWNER_NOTE.test(r.notes ?? '')
  // Owners found for businesses that got the old anonymous sequence (lib/reapproach.ts): a second contact, so
  // tracked apart from first-contact owners.
  const isReapproach = (r: Row) => REAPPROACH_NOTE.test(r.notes ?? '')
  const owner = cohort('Owner-finder contacts', rows.filter(isOwner))
  const reapproach = cohort('Re-approach owners (2nd contact)', rows.filter(isReapproach))
  const isOrigami = (r: Row) => ORIGAMI_NOTE.test(r.notes ?? '')
  const origami = cohort('Origami trial imports', rows.filter(isOrigami))
  const other = cohort('Other named contacts (since 10-07)', rows.filter(r => !isOwner(r) && !isReapproach(r) && !isOrigami(r) && r.initial_sent_at && r.initial_sent_at >= NAMED_RULE_START))
  const queuedOwners = rows.filter(r => isOwner(r) && r.status === 'queued').length

  const token = owner.replies.length || reapproach.replies.length || origami.replies.length || other.replies.length ? await getGmailAccessToken() : ''
  const replyBullets = async (c: Cohort) => {
    const items: string[] = []
    for (const r of c.replies) {
      const text = await latestReplyText(token, r.email)
      items.push(`${r.contact_name ?? ''}, ${r.business_name} <${r.email}>: "${text}"`)
    }
    return items
  }

  const remaining = Math.max(0, DECISION_SAMPLE - owner.sent)
  const needs: Need[] = remaining ? [] : [{
    text: `Ready to decide: ${owner.sent} owner-finder first emails are out. Count the genuinely interested replies below. ` +
      `2 or more per 100 sent: buy Firecrawl Hobby ($19/mo, about 165 owner lookups a month). 0 or 1: stay on the free tier ` +
      `and look at the offer and the email copy, because finding the right person is no longer the problem.`,
  }]
  const cohorts = [owner, reapproach, origami, other]
  const sections: Section[] = [
    { heading: 'Replies by group', table: { columns: ['Group', 'Sent', 'Other replies', 'Per 100'], rows: cohorts.map((c) => [c.label, c.sent, c.replied - c.optedOut, per100(c.replied - c.optedOut, c.sent)]) },
      note: '"Other replies" are every reply that was not an opt-out. Interested or not is your call; the text is below.' },
    { heading: 'Opt-outs and bounces', table: { columns: ['Group', 'Replies', 'Opt-outs', 'Bounced'], rows: cohorts.map((c) => [c.label, c.replied, c.optedOut, c.bounced]) } },
  ]
  for (const [heading, c] of [['Owner-finder replies', owner], ['Re-approach replies', reapproach], ['Origami import replies', origami], ['Other named replies', other]] as const) {
    const items = await replyBullets(c)
    sections.push({ heading, bullets: items.length ? items : ['None yet.'] })
  }
  const report: Report = {
    agent: 'Owner reply check',
    date: new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }),
    status: remaining ? 'ok' : 'attention',
    headline: remaining
      ? `Not ready to decide: ${owner.sent} of ${DECISION_SAMPLE} owner-finder first emails are out, ${queuedOwners} more queued.`
      : `Ready to decide on Firecrawl: ${owner.sent} owner-finder first emails are out.`,
    needs,
    stats: [
      { label: 'Owner-finder emails out', value: owner.sent, note: `the call needs ${DECISION_SAMPLE}` },
      { label: 'Owner replies, not opt-outs', value: owner.replied - owner.optedOut },
      { label: 'Owner replies per 100', value: per100(owner.replied - owner.optedOut, owner.sent) },
      { label: 'Owners queued', value: queuedOwners },
    ],
    sections,
    footer: 'Sent every Thursday at 14:30 UTC by /api/owner-reply-check. No email on a Thursday means it did not run.',
  }
  const html = renderReportHtml(report)
  const text = renderReportText(report)

  const subject = `Owner reply check: ${owner.sent} owner emails out, ${owner.replied - owner.optedOut} non-opt-out replies` +
    (remaining ? '' : ' - ready to decide')
  const strip = (c: Cohort) => ({ label: c.label, sent: c.sent, replied: c.replied, optedOut: c.optedOut, bounced: c.bounced })
  return { subject, html, text, owner: strip(owner), reapproach: strip(reapproach), origami: strip(origami), other: strip(other) }
}
