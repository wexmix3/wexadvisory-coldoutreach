// Pure rules for sending cold email from max@wexadvisory.com (Max, 2026-12-02: "start slowly with 3-6 per day
// and be strict; if it passes, ramp to 6-9, 9-12, 12-15"). I/O lives in lib/send-ramp.ts. No imports, so
// scripts/send-ramp.test.mts can run it with plain node.

export const STAGES = [
  { lo: 3, hi: 6 },
  { lo: 6, hi: 9 },
  { lo: 9, hi: 12 },
  { lo: 12, hi: 15 },
] as const
export const DAYS_PER_STAGE = 5 // sending days (weekdays) per stage before it can step up
export const MIN_SENDS_FOR_A_DAY = 3 // a day with 1-2 sends proves little, so it doesn't count toward stepping up

/** Daily cap: the low end for the first 2 sending days of a stage, the high end after that. */
export function capFor(stage: number, dayInStage: number): number {
  const s = STAGES[Math.min(Math.max(stage, 1), STAGES.length) - 1]
  return dayInStage <= 2 ? s.lo : s.hi
}

// A reply that reads like a spam complaint pauses everything. "report" alone is not enough: the Money Report
// pitch makes "send me the report" a normal reply.
// Matched against the reply's own text only (Gmail snippet), never the quoted subject.
export const COMPLAINT =
  /\b(spam|spamming|spammer|scam|harass\w*|unsolicited|report(ed|ing)? you|reported (this|it) (as|to)|how did you get (my|this|our) (email|address|info)|stop (emailing|contacting|spamming) (me|us))\b/i

export type Health = { bouncesToday: number; bouncesLast30: number; complaints: string[] }

/** Why sending must pause now, or null. Strict on purpose: a pause costs a day, a burned domain costs weeks. */
export function pauseReason(h: Health): string | null {
  if (h.complaints.length) return `complaint-like reply: ${h.complaints.join('; ')}`
  if (h.bouncesToday >= 2) return `${h.bouncesToday} bounces today`
  if (h.bouncesLast30 >= 2) return `${h.bouncesLast30} bounces in the last 30 Gmail sends`
  return null
}

/** Step up only after a full clean stage: 5 sending days, at most 1 bounce, no complaints. Never past stage 4. */
export function shouldAdvance(stage: number, sendingDaysInStage: number, stageBounces: number, stageComplaints: number): boolean {
  return stage < STAGES.length && sendingDaysInStage >= DAYS_PER_STAGE && stageBounces <= 1 && stageComplaints === 0
}

/** Every email is checked before it goes out; any problem means it is not sent. */
export function contentProblems(subject: string, body: string): string[] {
  const p: string[] = []
  if (!subject.trim() || subject.length > 120) p.push('subject empty or over 120 characters')
  if (/<[a-z!/]/i.test(body)) p.push('HTML in the body')
  if (/https?:\/\/|www\./i.test(body + ' ' + subject)) p.push('a link')
  if (/\{\{|\}\}/.test(body + subject)) p.push('an unfilled {{token}}')
  if (/\b(undefined|null|NaN)\b/.test(body + ' ' + subject)) p.push('a blank value (undefined/null)')
  if (!/reply\s+["“]?no["”]?/i.test(body)) p.push('no reply-"no" opt-out line')
  if (!/418 Broadway/.test(body)) p.push('no postal address')
  // aios context/cold-email-standard.md (2026-12-05): one shot per prospect, so the copy rules are checked on every
  // rendered email, not just on the template.
  const message = body.split(/\n\s*Max Wexley\s*\n/)[0].replace(/^Hi [^\n]*,\s*/, '')
  const words = message.split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).length
  if (words > MAX_BODY_WORDS) p.push(`body is ${words} words (max ${MAX_BODY_WORDS})`)
  if (/\bmy guess\b|something quicker|hope (this|you're|you are)|—/i.test(body + ' ' + subject)) p.push('a banned phrase (guess, second offer, filler or em dash)')
  // Mojibake signatures only ("â€", "Ã©", stray "Â" before a symbol, U+FFFD), so real names like "Château" still pass.
  if (/\bthe the\b|'s's\b|[™®]/i.test(body + ' ' + subject) || /â€|Ã[\u0080-¿©]|Â[\u0080-¿]|�/.test(body + ' ' + subject)) p.push('broken grammar or characters from the fill')
  return p
}

/** Words between the greeting and the signature. Hunter: 20-39 words get the most replies; Gong: 100 or fewer. */
export const MAX_BODY_WORDS = 90
