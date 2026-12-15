import { SupabaseClient } from '@supabase/supabase-js'
import { planRow, campaignStats, belongsInCrm, nyDay, type CrmProspect, type CrmRow, type CrmFields } from './crm-plan'

// Pushes engine facts into the Notion CRM ("Contacts & Deals") and the "Campaigns" table. Rules live in
// lib/crm-plan.ts. Writes go through the Wex OS Notion integration (NOTION_OS_API_KEY), so they show as the bot
// and never count as Max's edits in the OS usage check. Throws on any Notion or Supabase error: a silent miss
// here means a CRM that quietly drifts again.

const API = 'https://api.notion.com/v1'
const VERSION = '2025-09-03'
const WRITE_GAP_MS = 350 // Notion allows ~3 requests/second per integration

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`${name} not configured`)
  return v
}

async function notion<T>(path: string, method: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${env('NOTION_OS_API_KEY')}`, 'Notion-Version': VERSION, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    })
    if (res.status === 429 && attempt < 3) {
      await sleep(Number(res.headers.get('retry-after') ?? 1) * 1000)
      continue
    }
    if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < 1) {
      await sleep(1000)
      continue
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(`Notion ${method} ${path}: ${res.status} ${(data as { message?: string }).message ?? ''}`)
    return data as T
  }
}

type Page = { id: string; properties: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any

async function queryAll(dataSourceId: string): Promise<Page[]> {
  const out: Page[] = []
  let cursor: string | undefined
  do {
    const r = await notion<{ results: Page[]; has_more: boolean; next_cursor: string | null }>(
      `/data_sources/${dataSourceId}/query`, 'POST', { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) })
    out.push(...r.results)
    cursor = r.has_more ? r.next_cursor ?? undefined : undefined
  } while (cursor)
  return out
}

// ---- reading Notion properties ----
const text = (p: any): string | null => { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!p) return null
  const parts = p.title ?? p.rich_text
  if (parts) return parts.map((t: { plain_text: string }) => t.plain_text).join('') || null
  if (p.type === 'email') return p.email ?? null
  if (p.type === 'select') return p.select?.name ?? null
  if (p.type === 'date') return p.date?.start?.slice(0, 10) ?? null
  if (p.type === 'number') return p.number == null ? null : String(p.number)
  return null
}

function toRow(pg: Page): CrmRow {
  const pr = pg.properties
  return {
    id: pg.id, name: text(pr.Name), email: text(pr.Email)?.trim() ?? null, key: text(pr.Key)?.trim().toLowerCase() ?? null,
    stage: text(pr.Stage), project: text(pr.Project),
    lastTouch: text(pr['Last touch']), nextAction: text(pr['Next action']), nextDate: text(pr['Next date']),
  }
}

// ---- writing ----
const rt = (s: string) => ({ rich_text: s ? [{ type: 'text', text: { content: s.slice(0, 1900) } }] : [] })
const sel = (s: string) => ({ select: { name: s } })
const date = (s: string | null) => ({ date: s ? { start: s } : null })

function toProps(f: CrmFields): Record<string, unknown> {
  const p: Record<string, unknown> = {}
  if (f.name !== undefined) p.Name = { title: [{ type: 'text', text: { content: f.name } }] }
  if (f.company !== undefined) p.Company = rt(f.company)
  if (f.email !== undefined) p.Email = { email: f.email }
  if (f.type !== undefined) p.Type = sel(f.type)
  if (f.source !== undefined) p.Source = sel(f.source)
  if (f.project !== undefined) p.Project = sel(f.project)
  if (f.stage !== undefined) p.Stage = sel(f.stage)
  if (f.lastTouch !== undefined) p['Last touch'] = date(f.lastTouch)
  if (f.nextAction !== undefined) p['Next action'] = rt(f.nextAction ?? '')
  if (f.nextDate !== undefined) p['Next date'] = date(f.nextDate)
  if (f.notes !== undefined) p.Notes = rt(f.notes)
  if (f.key !== undefined) p.Key = rt(f.key)
  return p
}

const PROSPECT_COLS = 'id,business_name,contact_name,email,status,notes,campaign,industry,initial_sent_at,followup1_sent_at,followup2_sent_at,replied_at,crm_stage'

async function loadProspects(sb: SupabaseClient): Promise<CrmProspect[]> {
  const out: CrmProspect[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('prospects').select(PROSPECT_COLS).not('initial_sent_at', 'is', null).order('id').range(from, from + 999)
    if (error) throw new Error(`prospects read failed: ${error.message}`)
    out.push(...((data ?? []) as CrmProspect[]))
    if ((data ?? []).length < 1000) break
  }
  return out
}

export type CrmSyncResult = {
  created: string[]; updated: string[]; unchanged: number; skipped: string[]; failed: string[]; campaigns: string[]; summary: string
  /** Same numbers as `campaigns`, for the report email's table. */
  campaignStats?: { campaign: string; sent: number; replies: number; positive: number }[]
  stagesCopied?: number
}

export async function syncNotionCrm(sb: SupabaseClient, apply: boolean, now = new Date()): Promise<CrmSyncResult> {
  const crmDs = env('NOTION_CRM_DATA_SOURCE_ID')
  const campDs = env('NOTION_CAMPAIGNS_DATA_SOURCE_ID')
  const today = nyDay(now)

  const [prospects, pages] = await Promise.all([loadProspects(sb), queryAll(crmDs)])
  const rows = pages.map(toRow)
  // A Notion row matches by its Email or its Key (Key = lowercased email, or "email|name" for shared inboxes).
  const byAddr = new Map<string, CrmRow[]>()
  const index = (addr: string | null | undefined, r: CrmRow) => {
    if (!addr) return
    const k = addr.toLowerCase().split('|')[0].trim()
    const list = byAddr.get(k) ?? []
    if (!list.includes(r)) byAddr.set(k, [...list, r])
  }
  for (const r of rows) { index(r.email, r); index(r.key, r) }

  const res: CrmSyncResult = { created: [], updated: [], unchanged: 0, skipped: [], failed: [], campaigns: [], summary: '' }
  const seen = new Set<string>()
  // Only CRM-worthy prospects, so an automated non-reply row with the same address can't shadow a real one.
  for (const p of prospects.filter(belongsInCrm)) {
    const email = p.email.trim().toLowerCase()
    if (seen.has(email)) continue // one row per address
    seen.add(email)
    const matches = byAddr.get(email) ?? []
    if (matches.length > 1) { res.skipped.push(`${p.business_name} (${matches.length} Notion rows share ${email})`); continue }
    const action = planRow(p, matches[0] ?? null)
    if (!action) { if (matches[0]) res.unchanged++; continue }
    // One bad row must not stop the rest: collect failures and throw once at the end.
    try {
      if (action.kind === 'create') {
        if (apply) { await notion('/pages', 'POST', { parent: { type: 'data_source_id', data_source_id: crmDs }, properties: toProps(action.fields) }); await sleep(WRITE_GAP_MS) }
        res.created.push(p.business_name)
        const r: CrmRow = { id: `new:${email}`, name: action.fields.name ?? null, email, stage: action.fields.stage ?? null, project: action.fields.project ?? null, lastTouch: action.fields.lastTouch ?? null, nextAction: null, nextDate: null }
        rows.push(r)
        index(email, r)
      } else {
        if (apply) { await notion(`/pages/${action.rowId}`, 'PATCH', { properties: toProps(action.fields) }); await sleep(WRITE_GAP_MS) }
        res.updated.push(`${p.business_name}: ${Object.keys(action.fields).join(', ')}`)
        const r = rows.find((x) => x.id === action.rowId)
        if (r) {
          if (action.fields.stage) r.stage = action.fields.stage
          if (action.fields.project) r.project = action.fields.project
          if (action.fields.lastTouch) r.lastTouch = action.fields.lastTouch
        }
      }
    } catch (err) {
      res.failed.push(`${p.business_name}: ${err instanceof Error ? err.message : 'Unknown'}`)
    }
  }

  // Copy each row's Stage back onto the prospect (prospects.crm_stage), so the Monday scorecard can let Max's
  // judgment override the automatic reply tag without reading Notion itself. Only unambiguous one-row matches.
  let stagesCopied = 0
  for (const p of prospects) {
    const matches = byAddr.get(p.email.trim().toLowerCase()) ?? []
    if (matches.length > 1) continue // ambiguous: leave as is (already listed under skipped when CRM-worthy)
    const stage = matches[0]?.stage ?? null // no row any more (deleted in Notion) clears a stale stage
    if (stage === (p.crm_stage ?? null)) continue
    if (apply) {
      const { error } = await sb.from('prospects').update({ crm_stage: stage }).eq('id', p.id)
      if (error) { res.failed.push(`${p.business_name}: crm_stage write: ${error.message}`); continue }
    }
    stagesCopied++
  }

  // Campaigns: engine numbers + positive replies from the (just updated) Notion stages.
  const stats = campaignStats(prospects, rows)
  const campPages = await queryAll(campDs)
  for (const s of stats) {
    const pg = campPages.find((c) => text(c.properties.Campaign) === s.campaign)
    const rate = s.sent ? Math.round((s.replies / s.sent) * 1000) / 10 : 0
    const props: Record<string, unknown> = {
      Sent: { number: s.sent }, Replies: { number: s.replies }, 'Reply rate %': { number: rate }, Positive: { number: s.positive },
      Breakdown: rt(s.breakdown), Updated: date(today),
    }
    if (pg) {
      const stop = text(pg.properties['Stop date'])
      if (stop && stop < today && text(pg.properties.Verdict) === 'Running' && s.positive === 0) props.Verdict = sel('Stop date passed')
    } else {
      props.Campaign = { title: [{ type: 'text', text: { content: s.campaign } }] }
      props.Started = date(s.started)
      props.Verdict = sel('Running')
    }
    if (apply) {
      if (pg) await notion(`/pages/${pg.id}`, 'PATCH', { properties: props })
      else await notion('/pages', 'POST', { parent: { type: 'data_source_id', data_source_id: campDs }, properties: props })
      await sleep(WRITE_GAP_MS)
    }
    res.campaigns.push(`${s.campaign}: ${s.sent} sent, ${s.replies} replies, ${s.positive} positive`)
    ;(res.campaignStats ??= []).push({ campaign: s.campaign, sent: s.sent, replies: s.replies, positive: s.positive })
  }

  res.stagesCopied = stagesCopied
  res.summary = [
    `Notion CRM: ${res.created.length} added, ${res.updated.length} updated, ${res.unchanged} unchanged${res.skipped.length ? `, ${res.skipped.length} skipped` : ''}${res.failed.length ? `, ${res.failed.length} FAILED` : ''}${apply ? '' : ' (dry run)'}`,
    ...res.created.map((c) => `  added: ${c}`),
    ...res.skipped.map((c) => `  skipped: ${c}`),
    ...res.failed.map((c) => `  failed: ${c}`),
    `Campaigns: ${res.campaigns.join(' | ')}`,
    `Stages copied to the engine: ${stagesCopied}`,
  ].join('\n')
  if (res.failed.length) throw new Error(`${res.failed.length} CRM row(s) failed. ${res.summary}`)
  return res
}
