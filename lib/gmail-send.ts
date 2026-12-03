// Send one real plain-text email from max@wexadvisory.com through the Gmail API (no tracking pixel, no HTML part,
// no List-Unsubscribe bulk header: it reads as a person writing to a person). Follow-ups reply inside the first
// email's thread. No imports, so scripts can load it directly (node type stripping).

export const GMAIL_FROM = 'Max Wexley <max@wexadvisory.com>'
const API = 'https://gmail.googleapis.com/gmail/v1/users/me'

export class GmailSendError extends Error {
  readonly status: number
  readonly limitHit: boolean
  constructor(message: string, status: number, limitHit: boolean) {
    super(message)
    this.status = status
    this.limitHit = limitHit
  }
}

// RFC 2047 for non-ASCII subjects: split into encoded words of at most 39 UTF-8 bytes (each word stays under the
// 75-character limit), folded onto continuation lines. Plain ASCII passes through.
function encodeHeader(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return s
  const words: string[] = []
  let cur = ''
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch, 'utf8') > 39) { words.push(cur); cur = '' }
    cur += ch
  }
  if (cur) words.push(cur)
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ')
}

// One plain address only: a stored "a@x.com, b@y.com" must never fan out to several people.
export const SINGLE_ADDRESS = /^[^\s,;<>"()]+@[^\s,;<>"()]+\.[^\s,;<>"()]+$/
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

export function buildRaw(o: { to: string; subject: string; body: string; inReplyTo?: string | null }): string {
  if (/[\r\n]/.test(o.subject)) throw new Error('header injection: newline in subject')
  if (!SINGLE_ADDRESS.test(o.to)) throw new Error(`not a single plain email address: ${JSON.stringify(o.to).slice(0, 80)}`)
  const headers = [
    `From: ${GMAIL_FROM}`,
    `To: ${o.to}`,
    `Subject: ${encodeHeader(o.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: 8bit',
    ...(o.inReplyTo ? [`In-Reply-To: ${o.inReplyTo}`, `References: ${o.inReplyTo}`] : []),
  ]
  const body = o.body.replace(/\r?\n/g, '\r\n')
  return b64url(`${headers.join('\r\n')}\r\n\r\n${body}`)
}

async function api<T>(token: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, cache: 'no-store', signal: AbortSignal.timeout(15_000) })
  const text = await res.text()
  if (!res.ok) {
    // 429 or a 403 about limits/quota means Gmail is throttling the account: the ramp must pause, not retry.
    const limitHit = res.status === 429 || (res.status === 403 && /limit|quota|rate|suspend|abuse/i.test(text))
    throw new GmailSendError(`Gmail ${path}: ${res.status} ${text.slice(0, 300)}`, res.status, limitHit)
  }
  return JSON.parse(text) as T
}

/** Message-ID header of a sent message, so a follow-up can set In-Reply-To. */
export async function messageIdHeader(token: string, gmailMessageId: string): Promise<string | null> {
  const m = await api<{ payload?: { headers?: { name: string; value: string }[] } }>(token, `/messages/${gmailMessageId}?format=metadata&metadataHeaders=Message-ID`)
  return m.payload?.headers?.find((h) => h.name.toLowerCase() === 'message-id')?.value ?? null
}

export async function sendPlain(token: string, o: { to: string; subject: string; body: string; threadId?: string | null; inReplyTo?: string | null }): Promise<{ id: string; threadId: string }> {
  const raw = buildRaw(o)
  return api<{ id: string; threadId: string }>(token, '/messages/send', { method: 'POST', body: JSON.stringify({ raw, ...(o.threadId ? { threadId: o.threadId } : {}) }) })
}
