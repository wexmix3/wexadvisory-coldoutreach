// Builds the daily "Outreach: N sent today" report in the shared layout (lib/report-email.ts).
import type { ManualRow } from '@/lib/manual-sync'
import type { CrmSyncResult } from '@/lib/notion-crm-sync'
import type { Need, Report, Section } from '@/lib/report-email'

export const TEMPLATE_LABELS: Record<string, string> = {
  initial: 'Initial',
  followup1: 'Follow-up 1',
  followup2: 'Follow-up 2',
}

// Discovery adds few prospects a day by design (Hunter allows 50 lookups a month),
// so "added 0" for a day is normal and several days of it is not.
export type Supply = {
  added_today: number
  added_today_named: number
  added_today_from_hunter: number
  ready_to_send: number
  owner_searched: number
  owner_found: number
  reapproach_checked: number
  reapproach_candidates: number
  reapproach_queued: number
}

export type DailyEmailInput = {
  total_sent: number
  total_failed: number
  by_template: { template_type: string; sent: number; failed: number }[]
  last_sent_at: string | null
  date: string
  supply: Supply
  manual: { text: string; failed: boolean; newReply: boolean; rows?: ManualRow[] }
  crm: { text: string; failed: boolean; rampPaused?: boolean; result?: CrmSyncResult }
  ramp?: { line: string; paused: boolean }
}

const DASHBOARD = 'https://outreach-tool-inky.vercel.app'

/** Subject is unchanged from before the layout change, so Gmail filters and searches keep working. */
export function dailySubject(i: DailyEmailInput): string {
  const noActivity = i.total_sent === 0 && i.total_failed === 0
  const flag = (i.manual.failed ? '⚠️ Pitch sync failed · ' : i.manual.newReply ? 'New reply to a hand-sent pitch · ' : '')
    + (i.crm.failed ? '⚠️ Notion sync failed · ' : '')
    + (i.crm.rampPaused ? '⚠️ Gmail sending paused · ' : '')
  return noActivity ? `Outreach: ${flag}⚠️ No sends today · ${i.date}` : `Outreach: ${flag}${i.total_sent} sent today · ${i.date}`
}

const STATUS_LABEL: Record<string, string> = { followup2_sent: 'On follow-up 2', followup1_sent: 'On follow-up 1', initial_sent: 'First email sent', replied: 'Replied', bounced: 'Bounced', exhausted: 'Sequence finished' }
const prettyDate = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })

export function buildDailyReport(i: DailyEmailInput): Report {
  const { supply: s } = i
  const noActivity = i.total_sent === 0 && i.total_failed === 0
  const rows = i.manual.rows ?? []
  const newReplies = rows.filter((r) => r.new_reply)
  const due = rows.filter((r) => r.due_today)

  const needs: Need[] = []
  if (noActivity) needs.push({ text: 'No outreach emails went out today. The 2 PM UTC send job may not have run, or nothing was queued. Check the dashboard.', link: { label: 'Open the dashboard', url: DASHBOARD } })
  if (i.total_failed > 0) needs.push({ text: `${i.total_failed} email${i.total_failed === 1 ? '' : 's'} failed to send today.` })
  if (i.crm.rampPaused) needs.push({ text: i.ramp?.line ?? 'Gmail sending is paused.' })
  if (i.manual.failed) needs.push({ text: i.manual.text })
  if (i.crm.failed) needs.push({ text: i.crm.text })
  for (const r of newReplies) needs.push({ text: `New reply to your hand-sent pitch: ${r.business} (${r.contact}). Read it in Gmail.` })
  if (due.length) needs.push({ text: `Follow-ups due today, drafts are waiting in each Gmail thread: ${due.map((r) => r.business).join(', ')}.` })

  const status = noActivity || i.total_failed > 0 || i.manual.failed || i.crm.failed || i.crm.rampPaused ? 'problem' : needs.length ? 'attention' : 'ok'
  const sentParts = i.by_template.filter((t) => t.sent > 0).map((t) => `${t.sent} ${(TEMPLATE_LABELS[t.template_type] ?? t.template_type).toLowerCase()}`)
  const headline = noActivity
    ? 'No outreach emails went out today.'
    : `${i.total_sent} email${i.total_sent === 1 ? '' : 's'} went out (${sentParts.join(', ')}). ${i.total_failed ? `${i.total_failed} failed.` : 'Nothing failed.'}`

  const lastSent = i.last_sent_at
    ? new Date(i.last_sent_at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' })
    : 'None today'

  const sections: Section[] = [
    { heading: 'Sending', rows: [
      ...i.by_template.map((t) => ({ label: TEMPLATE_LABELS[t.template_type] ?? t.template_type, value: t.failed ? `${t.sent} sent, ${t.failed} failed` : t.sent, tone: t.failed ? 'bad' as const : undefined })),
      { label: 'Last send', value: lastSent },
      ...(i.ramp ? [{ label: 'Gmail warm-up', value: i.ramp.line, tone: i.ramp.paused ? 'bad' as const : undefined }] : []),
    ] },
    { heading: 'Finding prospects', rows: [
      { label: 'New today', value: `${s.added_today} (${s.added_today_named} named, ${s.added_today_from_hunter} from Hunter)` },
      s.owner_searched
        ? { label: 'Owner finder', value: `Searched ${s.owner_searched}, found ${s.owner_found}` }
        : { label: 'Owner finder', value: 'Did not run', tone: 'muted' },
      s.reapproach_checked || s.reapproach_queued
        ? { label: 'Re-approach', value: `Checked ${s.reapproach_checked}, ${s.reapproach_candidates} candidates, ${s.reapproach_queued} queued` }
        : { label: 'Re-approach', value: 'Nothing checked', tone: 'muted' },
      { label: 'Named, waiting for a first email', value: s.ready_to_send },
    ] },
  ]
  const camp = i.crm.result?.campaignStats
  if (camp?.length) {
    sections.push({ heading: 'Campaigns, all time', table: { columns: ['Campaign', 'Sent', 'Replies', 'Positive'], rows: [...camp].sort((a, b) => b.sent - a.sent).map((c) => [c.campaign, c.sent, c.replies, c.positive]) } })
  }
  if (rows.length) {
    const counts = rows.reduce<Record<string, number>>((a, r) => ((a[r.status] = (a[r.status] ?? 0) + 1), a), {})
    sections.push({ heading: `Hand-sent pitches (${rows.length})`, rows: Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ label: STATUS_LABEL[k] ?? k, value: v, tone: k === 'replied' ? 'good' as const : undefined })) })
  } else if (!i.manual.failed && i.manual.text) {
    sections.push({ heading: 'Hand-sent pitches', bullets: [i.manual.text] })
  }
  const r = i.crm.result
  if (r) {
    sections.push({ heading: 'Notion CRM', rows: [
      { label: 'Synced', value: `${r.created.length} added, ${r.updated.length} updated, ${r.unchanged} unchanged${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}` },
      { label: 'Stages copied to the engine', value: r.stagesCopied ?? 0 },
    ] })
    const named = [...r.created.map((c) => `Added: ${c}`), ...r.skipped.map((c) => `Skipped: ${c}`)]
    if (named.length) sections.push({ heading: 'Notion CRM changes', bullets: named })
  }

  return {
    agent: 'Outreach',
    date: prettyDate(i.date),
    status,
    headline,
    needs,
    stats: [
      { label: 'Sent today', value: i.total_sent },
      { label: 'Failed', value: i.total_failed },
      { label: 'Ready for a first email', value: s.ready_to_send },
      { label: 'New prospects today', value: s.added_today },
    ],
    sections,
    button: { label: 'Open the outreach dashboard', url: DASHBOARD },
    footer: 'Sent by the outreach engine, Mon to Fri after the daily send. "Did not run" for the owner finder or re-approach means they were out of free Firecrawl credits, had nothing left to check, or their morning job (11:30 or 12:00 UTC) failed.',
  }
}

