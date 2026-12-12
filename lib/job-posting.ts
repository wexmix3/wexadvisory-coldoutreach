// The "Hiring service firms" campaign quotes a small firm's own job posting (Max, 2026-12-11, aios "CLAUDE APPS GO").
// The finding sentence is written by hand at import, from the live posting, and quotes two duties word for word.
// Every day before sending we re-read the public posting and confirm it is still open and still lists those duties;
// anything else means the sentence is no longer a checked fact and the prospect is held. Pure (no imports), so
// scripts/job-posting.test.mts runs it with plain node.

export type PostingData = { job_id: string; job_url: string; role: string; posted: string; duties: string[] }

export type Posting = { title: string; closed: boolean; description: string }

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')

/** Reads LinkedIn's public job page (jobs-guest/jobs/api/jobPosting/<id>). null when the page has no job on it. */
export function parsePosting(html: string): Posting | null {
  const title = decode((html.match(/topcard__title"?>([^<]*)/) || [])[1] ?? '').trim()
  if (!title) return null
  const m = html.match(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/)
  const description = decode((m ? m[1] : '').replace(/<br\s*\/?>|<\/?(li|p|ul|ol)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim()
  return { title, closed: /no longer accepting applications/i.test(html), description }
}

// Quotes are matched loosely on spacing, case and punctuation so a re-flowed line still counts, but every word must
// still be there in the same order.
const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

/** Why the quoted posting can no longer be quoted, or null if it still can. */
export function postingProblem(p: Posting | null, data: PostingData): string | null {
  if (!p) return 'posting not found'
  if (p.closed) return 'posting closed (no longer accepting applications)'
  if (!data.duties?.length) return 'no duties recorded for this finding'
  const text = flat(p.description)
  const missing = data.duties.filter((d) => !text.includes(flat(d)))
  return missing.length ? `posting no longer lists: ${missing.join('; ')}` : null
}

/** 'Saw Okler Roofing is hiring a bookkeeper (posted Dec 11). The posting lists "X" and "Y".' Quoted, because they are. */
export function findingSentence(business: string, data: Pick<PostingData, 'role' | 'posted' | 'duties'>): string {
  const d = new Date(`${data.posted}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) throw new Error(`bad posted date: ${data.posted}`)
  if (data.duties.length !== 2) throw new Error('a finding quotes exactly two duties')
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const article = /^[aeiou]/i.test(data.role) ? 'an' : 'a'
  return `Saw ${business} is hiring ${article} ${data.role} (posted ${date}). The posting lists "${data.duties[0]}" and "${data.duties[1]}".`
}
