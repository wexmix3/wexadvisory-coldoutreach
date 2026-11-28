// Render migration 026's initial v10 (and live v7 for comparison) with the real renderer.
// Run: npx tsx scripts/preview-026.local.ts "<pain_signal>"
import fs from 'fs'
import { renderTemplate } from '../lib/tokens'
import type { Prospect } from '../lib/types'

const sqlBody = (file: string, variant: number, type = 'initial') => {
  const sql = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  const m = sql.match(new RegExp(`\\('${type}', ${variant}, '([^']*)',\\n'((?:[^']|'')*)'`))
  if (!m) throw new Error(`initial v${variant} not found in ${file}`)
  return { subject: m[1], body: m[2].replace(/''/g, "'") }
}
const prospect = {
  id: 'preview', business_name: 'Humanitary Medical Center Tampa', contact_name: 'Ana', industry: 'Healthcare clinics',
  city: 'Tampa', pain_signal: process.argv[2] ?? 'returning patient calls and voicemails', custom_intro: '',
} as unknown as Prospect

let bad = 0
for (const [label, t] of [
  ['initial v10', sqlBody('migrations/026_card_fee_offer_initial.sql', 10)],
  ['initial v7', sqlBody('migrations/022_named_contact_templates.sql', 7)],
  ['followup1 v7', sqlBody('migrations/026_card_fee_offer_initial.sql', 7, 'followup1')],
] as const) {
  const subject = renderTemplate(t.subject, prospect, '')
  const body = renderTemplate(t.body, prospect, '')
  const words = body.split(/\n/).slice(0, body.split(/\n/).findIndex(l => l.startsWith('Max Wexley'))).join(' ').split(/\s+/).filter(Boolean).length
  const problems = [
    /\{\{/.test(subject + body) && 'unreplaced token',
    /[–—]/.test(body) && 'em/en dash',
    /https?:\/\//.test(body) && 'link in a plain-text initial',
    !/418 Broadway/.test(body) && 'postal address missing',
    !/Reply "no"/.test(body) && 'opt-out line missing',
  ].filter(Boolean)
  if (problems.length) bad++
  console.log(`===== ${label} | subject: ${subject} | ${words} words before the signature | ${problems.length ? 'PROBLEMS: ' + problems.join(', ') : 'checks ok'}\n${body}\n`)
}
process.exit(bad ? 1 : 0)
