// Table tests for pickComplaintReviews() and validateReviewSignal() (B-312). No network, no API calls.
// Fixture: real Google Places reviews from 3 Text Searches on 2026-11-23 (scripts/fixtures/places-reviews-2026-11-23.json).
// Run: npx tsx scripts/review-signal-cases.ts
import fs from 'fs'
import path from 'path'
import { pickComplaintReviews, validateReviewSignal, type PlaceReview } from '../lib/reviews'

const fixture: { name: string; reviews: PlaceReview[] }[] = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'places-reviews-2026-11-23.json'), 'utf8'),
)
const byName = (n: string) => fixture.find(p => p.name === n)!.reviews
const NOW = new Date('2026-11-23T12:00:00Z')
let failures = 0
let total = 0
const check = (ok: boolean, label: string, detail = '') => {
  total++
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` ${detail}`}`)
}

// pickComplaintReviews
const humanitary = pickComplaintReviews(byName('Humanitary Medical Center Tampa'), NOW)
check(humanitary.length === 2, 'Humanitary: both 1-star reviews kept, the three 5-star dropped', `got ${humanitary.length}`)
check(humanitary[0]?.date === '2026-09-09' && humanitary[1]?.date === '2026-07-27', 'newest first', JSON.stringify(humanitary.map(r => r.date)))
check(humanitary.every(r => r.stars === 1), 'stars carried through')

const stewart = pickComplaintReviews(byName('Stewart Law Offices - Workers Compensation & Car Accident Lawyers'), NOW)
check(stewart.length === 0, 'Stewart Law: praise ("immediate responses") never reaches the model', `got ${stewart.length}`)

const whole = pickComplaintReviews(byName('Whole Property Management'), NOW)
check(whole.length === 0, 'Whole PM: all 5-star, nothing picked', `got ${whole.length}`)

const keyrenter = pickComplaintReviews(byName('Keyrenter Property Management Denver'), NOW)
check(keyrenter.length === 1 && keyrenter[0].date === '2026-11-17', 'Keyrenter: the one recent 1-star kept')

// The fixture has no old low-star review, so this one is a real review with its date moved back (labelled as such).
const realOneStar = byName('Browning & Long, PLLC').find(r => r.rating === 1)!
check(pickComplaintReviews([{ ...realOneStar, publishTime: '2025-10-01T00:00:00Z' }], NOW).length === 0, 'older than 12 months is dropped (date moved back)')
check(pickComplaintReviews([{ ...realOneStar, rating: 3 }], NOW).length === 0, '3 stars is not a complaint review')
check(pickComplaintReviews([{ ...realOneStar, rating: 2 }], NOW).length === 1, '2 stars is kept')
check(pickComplaintReviews([{ ...realOneStar, publishTime: undefined }], NOW).length === 0, 'no publish time is dropped')
check(pickComplaintReviews([{ ...realOneStar, publishTime: '2026-12-25T00:00:00Z' }], NOW).length === 0, 'future date is dropped')
check(pickComplaintReviews([{ rating: 1, publishTime: '2026-11-01T00:00:00Z', text: { text: 'Bad.' } }], NOW).length === 0, 'too short to quote is dropped')
check(pickComplaintReviews(undefined, NOW).length === 0, 'no reviews field')
check(pickComplaintReviews([null as unknown as PlaceReview, realOneStar], NOW).length === 1, 'a null entry is skipped, not thrown (reviewer NIT 1)')
const emojiCut = pickComplaintReviews([{ ...realOneStar, text: { text: 'x' + '\u{1F621}'.repeat(400) } }], NOW)[0].text
check(!/[\uD800-\uDBFF]\.\.\.$/.test(emojiCut), 'a cut never leaves half an emoji before "..." (reviewer NIT 2)')
check(pickComplaintReviews(Array(6).fill(realOneStar), NOW).length === 3, 'at most 3 reviews')
check(pickComplaintReviews([{ ...realOneStar, text: { text: 'x'.repeat(900) } }], NOW)[0].text.length === 603, 'one unbroken 900-char word is cut at 600 plus "..."')
const longReal = { ...realOneStar, text: { text: (byName('Humanitary Medical Center Tampa').find(r => r.publishTime?.startsWith('2026-07-27'))!.text!.text as string) } }
const cutReal = pickComplaintReviews([longReal], NOW)[0].text
check(cutReal.endsWith('...') && cutReal.length <= 603 && /[\p{L}\p{N}.,!?]\.\.\.$/u.test(cutReal) && !/\s\.\.\.$/.test(cutReal), 'real 1,600-char review is cut at a word boundary (live run once quoted "...for upd")', cutReal.slice(-40))

// validateReviewSignal: the model's quote must appear word for word in a review it was shown.
const quoteCases: [unknown, string | null, string][] = [
  ['They never answer their phone calls.', '2026-07-27', 'exact sentence from the 07-27 review'],
  ['they never answer their phone calls', '2026-07-27', 'case and trailing period differ'],
  ['"They never answer their phone calls."', '2026-07-27', 'wrapped in quote marks'],
  ['They never  answer their\nphone calls', '2026-07-27', 'extra whitespace'],
  ["they don't return calls", '2026-07-27', 'a later phrase in the same review'],
  ['They never return my phone calls', null, 'paraphrase is rejected'],
  ['The front desk was rude to me', null, 'invented complaint is rejected'],
  ['phone', null, 'too short to be a quote'],
  ['x'.repeat(201), null, 'too long'],
  [null, null, 'model returned null'],
  ['null', null, 'model returned the string "null"'],
  [42, null, 'wrong type'],
  ['They never answer their pho', null, 'ends mid-word'],
  ['ever answer their phone calls', null, 'starts mid-word ("ever" inside "never")'],
  ["they don't return calls.", '2026-07-27', 'model added a trailing period'],
]
for (const [candidate, expected, label] of quoteCases) {
  const got = validateReviewSignal(candidate, humanitary)
  check((got?.date ?? null) === expected, `quote: ${label}`, `-> ${JSON.stringify(got)} (expected date ${expected})`)
}
check(validateReviewSignal('They never answer their phone calls.', []) === null, 'quote with no reviews shown is rejected')
const keyReviews = pickComplaintReviews(byName('Keyrenter Property Management Denver'), NOW)
const lastWords = keyReviews[0].text.replace(/\.\.\.$/, '').split(' ').slice(-4).join(' ')
check(validateReviewSignal(lastWords, keyReviews) === null, 'quote running into the cut-off "..." is rejected', lastWords)
check(validateReviewSignal('immediate responses and fast and efficient work', stewart) === null, 'praise from an unpicked 5-star review is rejected')

console.log(`\n${total - failures}/${total} passed`)
process.exit(failures ? 1 : 0)
