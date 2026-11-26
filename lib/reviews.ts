// Google reviews as a lead signal (X bookmark B-312, 2026-11-23). A recent 1-2 star
// review saying a business never calls back is a dated, public problem we can open on.
// Places returns at most 5 reviews per business, "sorted by relevance", so most
// businesses show none; this only ever adds a signal, it never removes a prospect.

export interface PlaceReview {
  rating?: number
  publishTime?: string
  text?: { text?: string }
  originalText?: { text?: string }
}

export interface ComplaintReview {
  stars: number
  date: string // YYYY-MM-DD
  text: string
}

export interface ReviewSignal {
  quote: string
  date: string // YYYY-MM-DD, the review's publish date
}

const MAX_STARS = 2
const MAX_AGE_DAYS = 365
const MAX_REVIEWS = 3
const MAX_REVIEW_CHARS = 600 // 400 cut Keyrenter's real complaint mid-sentence in the 11-23 live run
const MIN_QUOTE_CHARS = 12
const MAX_QUOTE_CHARS = 200

// All quote marks become ' on both sides: the prompt asks for single quotes inside the quote.
const normalise = (s: string) => s.toLowerCase().replace(/[‘’“”"]/g, "'").replace(/\s+/g, ' ').trim()

// The low-star reviews from the last year that the model gets to read, newest first.
// Praise ("immediate responses") never reaches the model, so it cannot be misread as a complaint.
export function pickComplaintReviews(reviews: PlaceReview[] | undefined, now: Date = new Date()): ComplaintReview[] {
  if (!Array.isArray(reviews)) return []
  const cutoff = now.getTime() - MAX_AGE_DAYS * 86_400_000
  return reviews
    .filter((r): r is PlaceReview => !!r && typeof r === 'object')
    .map(r => ({
      stars: typeof r.rating === 'number' ? r.rating : NaN,
      time: r.publishTime ? Date.parse(r.publishTime) : NaN,
      text: (r.text?.text ?? r.originalText?.text ?? '').replace(/\s+/g, ' ').trim(),
    }))
    .filter(r => r.stars >= 1 && r.stars <= MAX_STARS && Number.isFinite(r.time) && r.time >= cutoff && r.time <= now.getTime() && r.text.length >= 20)
    .sort((a, b) => b.time - a.time)
    .slice(0, MAX_REVIEWS)
    .map(r => ({ stars: r.stars, date: new Date(r.time).toISOString().slice(0, 10), text: cutAtWord(r.text, MAX_REVIEW_CHARS) }))
}

// A review cut mid-word lets the model quote half a word ("chasing them down for upd").
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  let cut = text.slice(0, max)
  // Never end on half an emoji: a lone surrogate can break the request JSON.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  const lastSpace = cut.lastIndexOf(' ')
  return `${(lastSpace > max / 2 ? cut.slice(0, lastSpace) : cut).trim()}...`
}

// The model's quote is kept only if it appears word for word in one of the reviews it
// was shown, so an invented or paraphrased complaint can never reach an email.
export function validateReviewSignal(candidate: unknown, reviews: ComplaintReview[]): ReviewSignal | null {
  if (typeof candidate !== 'string' || reviews.length === 0) return null
  const quote = candidate.replace(/\s+/g, ' ').trim()
    .replace(/^["'“‘]+|["'”’]+$/g, '').trim()
    .replace(/[.!?,;:]+$/, '').trim()
  if (quote.length < MIN_QUOTE_CHARS || quote.length > MAX_QUOTE_CHARS) return null
  if (/^(null|none|n\/a)$/i.test(quote)) return null
  const needle = normalise(quote)
  // Whole words only: the match must not start or end inside a word, and must not
  // run into the "..." that marks a review cut short.
  const source = reviews.find(r => {
    const hay = normalise(r.text)
    let at = hay.indexOf(needle)
    while (at !== -1) {
      const before = hay[at - 1] ?? ' '
      const after = hay.slice(at + needle.length)
      if (!/[\p{L}\p{N}]/u.test(before) && !/^[\p{L}\p{N}]/u.test(after) && after !== '...') return true
      at = hay.indexOf(needle, at + 1)
    }
    return false
  })
  return source ? { quote, date: source.date } : null
}

export function formatReviewsForPrompt(reviews: ComplaintReview[]): string {
  return reviews.map(r => `- (${r.date}, ${r.stars} star${r.stars === 1 ? '' : 's'}) "${r.text}"`).join('\n')
}
