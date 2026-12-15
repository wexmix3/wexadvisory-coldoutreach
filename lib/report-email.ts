// One layout for every agent report email.
// Order is fixed: status + headline, what needs you, key numbers, details, footer.
// Inline styles and tables only, so Gmail on iPhone shows it as designed.

export type Status = 'ok' | 'attention' | 'problem'
export type Need = { text: string; due?: string; link?: { label: string; url: string } }
export type Stat = { label: string; value: string | number; note?: string }
export type Row = { label: string; value: string | number; tone?: 'muted' | 'warn' | 'bad' | 'good' }
export type Section = ({ heading: string; note?: string }) & (
  | { rows: Row[] }
  | { bullets: string[] }
  | { text: string } // a block kept as written (line breaks shown), e.g. a draft to paste
  | { table: { columns: string[]; rows: (string | number)[][] } })
export type Report = {
  agent: string            // "Outreach"
  date: string             // "Mon, Dec 15"
  status: Status
  headline: string         // one sentence, the point
  needs: Need[]            // empty = "Nothing needs you"
  stats?: Stat[]           // 2 to 4 key numbers
  sections?: Section[]
  button?: { label: string; url: string }
  footer?: string          // who sent it, when it runs, cost
}

const C = {
  ink: '#18181b', sub: '#52525b', mute: '#71717a', line: '#e4e4e7', page: '#f4f4f5', card: '#ffffff',
  ok: '#15803d', okBg: '#f0fdf4', warn: '#b45309', warnBg: '#fffbeb', bad: '#b91c1c', badBg: '#fef2f2',
}
const STATUS: Record<Status, { word: string; fg: string; bg: string }> = {
  ok: { word: 'On track', fg: C.ok, bg: C.okBg },
  attention: { word: 'Needs you', fg: C.warn, bg: C.warnBg },
  problem: { word: 'Problem', fg: C.bad, bg: C.badBg },
}
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"

const LONG = 32 // a row value longer than this sits under its label instead of beside it
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const tone = (t?: Row['tone']) => t === 'warn' ? C.warn : t === 'bad' ? C.bad : t === 'good' ? C.ok : t === 'muted' ? C.mute : C.ink

/** Subject line: "Outreach · 6 sent, nothing needs you · Dec 15" style. */
export function reportSubject(r: Report, short: string): string {
  const flag = r.status === 'problem' ? 'Problem: ' : r.needs.length ? `${r.needs.length} need${r.needs.length === 1 ? 's' : ''} you · ` : ''
  return `${r.agent} · ${flag}${short} · ${r.date}`
}

function needsBlock(r: Report): string {
  if (!r.needs.length) {
    return `<tr><td style="padding:0 24px 20px"><div style="background:${C.okBg};border-radius:10px;padding:12px 14px;font:15px/1.4 ${FONT};color:${C.ok}"><b>Nothing needs you today.</b></div></td></tr>`
  }
  const items = r.needs.map((n, i) => `
    <tr><td valign="top" style="width:26px;padding:8px 0;font:700 15px/1.4 ${FONT};color:${C.warn}">${i + 1}</td>
    <td style="padding:8px 0;font:15px/1.45 ${FONT};color:${C.ink}">${esc(n.text)}${n.due ? `<div style="font:13px/1.4 ${FONT};color:${C.warn};margin-top:2px">Due ${esc(n.due)}</div>` : ''}${n.link ? `<div style="margin-top:4px"><a href="${esc(n.link.url)}" style="font:600 14px/1.4 ${FONT};color:${C.ink}">${esc(n.link.label)} &rarr;</a></div>` : ''}</td></tr>`).join('')
  return `<tr><td style="padding:0 24px 20px"><div style="background:${C.warnBg};border-radius:10px;padding:12px 14px">
    <div style="font:700 13px/1.4 ${FONT};color:${C.warn};margin-bottom:2px">What needs you</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${items}</table></div></td></tr>`
}

function statsBlock(stats: Stat[]): string {
  const cells = stats.map((s) => `<td width="50%" valign="top" style="padding:6px"><div style="border:1px solid ${C.line};border-radius:10px;padding:12px 14px">
    <div style="font:700 26px/1.1 ${FONT};color:${C.ink}">${esc(s.value)}</div>
    <div style="font:13px/1.35 ${FONT};color:${C.sub};margin-top:4px">${esc(s.label)}</div>${s.note ? `<div style="font:12px/1.35 ${FONT};color:${C.mute}">${esc(s.note)}</div>` : ''}</div></td>`)
  const rows: string[] = []
  for (let i = 0; i < cells.length; i += 2) rows.push(`<tr>${cells[i]}${cells[i + 1] ?? '<td width="50%"></td>'}</tr>`)
  return `<tr><td style="padding:0 18px 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.join('')}</table></td></tr>`
}

function sectionBlock(s: Section): string {
  const head = `<div style="font:700 15px/1.3 ${FONT};color:${C.ink};padding:16px 0 6px;border-top:1px solid ${C.line}">${esc(s.heading)}</div>`
  let body = ''
  if ('rows' in s) {
    body = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${s.rows.map((r) => String(r.value).length > LONG
      ? `<tr><td colspan="2" style="padding:6px 0"><div style="font:13px/1.4 ${FONT};color:${C.sub}">${esc(r.label)}</div>
      <div style="font:14px/1.45 ${FONT};color:${tone(r.tone)}">${esc(r.value)}</div></td></tr>`
      : `<tr>
      <td style="padding:5px 12px 5px 0;font:14px/1.4 ${FONT};color:${C.sub}">${esc(r.label)}</td>
      <td align="right" style="padding:5px 0;font:600 14px/1.4 ${FONT};color:${tone(r.tone)}">${esc(r.value)}</td></tr>`).join('')}</table>`
  } else if ('text' in s) {
    body = `<div style="white-space:pre-wrap;font:14px/1.5 ${FONT};color:${C.ink};background:${C.page};border-radius:8px;padding:10px 12px">${esc(s.text)}</div>`
  } else if ('bullets' in s) {
    body = s.bullets.map((b) => `<div style="font:14px/1.45 ${FONT};color:${C.ink};padding:4px 0 4px 14px;text-indent:-14px">&bull;&nbsp;${esc(b)}</div>`).join('')
  } else {
    const th = s.table.columns.map((c, i) => `<td ${i ? 'align="right"' : ''} style="padding:6px 0 6px ${i ? '10px' : '0'};font:600 12px/1.3 ${FONT};color:${C.mute};border-bottom:1px solid ${C.line}">${esc(c)}</td>`).join('')
    const tr = s.table.rows.map((r) => `<tr>${r.map((v, i) => `<td ${i ? 'align="right"' : ''} style="padding:6px 0 6px ${i ? '10px' : '0'};font:${i ? '600 ' : ''}14px/1.35 ${FONT};color:${C.ink};border-bottom:1px solid ${C.line}">${esc(v)}</td>`).join('')}</tr>`).join('')
    body = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${th}</tr>${tr}</table>`
  }
  const note = s.note ? `<div style="font:12px/1.45 ${FONT};color:${C.mute};padding-top:6px">${esc(s.note)}</div>` : ''
  return `<tr><td style="padding:0 24px 8px">${head}${body}${note}</td></tr>`
}

export function renderReportHtml(r: Report): string {
  const st = STATUS[r.status]
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:${C.page}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page}"><tr><td align="center" style="padding:16px 10px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:${C.card};border-radius:14px">
<tr><td style="padding:20px 24px 4px;font:13px/1.4 ${FONT};color:${C.mute}">${esc(r.agent)} &middot; ${esc(r.date)}
  <span style="display:inline-block;margin-left:6px;padding:2px 9px;border-radius:99px;background:${st.bg};color:${st.fg};font-weight:700">${st.word}</span></td></tr>
<tr><td style="padding:6px 24px 16px;font:700 21px/1.3 ${FONT};color:${C.ink}">${esc(r.headline)}</td></tr>
${needsBlock(r)}
${r.stats?.length ? statsBlock(r.stats) : ''}
${(r.sections ?? []).map(sectionBlock).join('')}
${r.button ? `<tr><td style="padding:16px 24px 4px"><a href="${esc(r.button.url)}" style="display:inline-block;background:${C.ink};color:#ffffff;text-decoration:none;font:600 15px/1 ${FONT};padding:13px 18px;border-radius:10px">${esc(r.button.label)}</a></td></tr>` : ''}
<tr><td style="padding:16px 24px 22px;font:12px/1.45 ${FONT};color:${C.mute}">${esc(r.footer ?? '')}</td></tr>
</table></td></tr></table></body></html>`
}

/** Plain-text twin, same order, for mail apps that show text only. */
export function renderReportText(r: Report): string {
  const out: string[] = [`${r.agent} · ${r.date} · ${STATUS[r.status].word}`, '', r.headline, '']
  if (!r.needs.length) out.push('Nothing needs you today.')
  else { out.push('WHAT NEEDS YOU'); r.needs.forEach((n, i) => out.push(`${i + 1}. ${n.text}${n.due ? ` (due ${n.due})` : ''}${n.link ? `\n   ${n.link.label}: ${n.link.url}` : ''}`)) }
  if (r.stats?.length) { out.push('', 'KEY NUMBERS'); r.stats.forEach((s) => out.push(`${s.label}: ${s.value}${s.note ? ` (${s.note})` : ''}`)) }
  for (const s of r.sections ?? []) {
    out.push('', s.heading.toUpperCase())
    if ('rows' in s) s.rows.forEach((x) => out.push(`${x.label}: ${x.value}`))
    else if ('bullets' in s) s.bullets.forEach((b) => out.push(`- ${b}`))
    else if ('text' in s) out.push(s.text)
    else { out.push(s.table.columns.join(' | ')); s.table.rows.forEach((row) => out.push(row.join(' | '))) }
    if (s.note) out.push(s.note)
  }
  if (r.button) out.push('', `${r.button.label}: ${r.button.url}`)
  if (r.footer) out.push('', r.footer)
  return out.join('\n')
}
