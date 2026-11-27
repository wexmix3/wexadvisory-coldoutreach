-- Migration 026 (2026-11-25): test a "save money" offer in the first email (X bookmark B-314).
-- Context: aios state/worksheets/outreach-review-signal-2026-11-23.md (B-312 + B-314)
--
-- Both live first emails sell saving time (v7: "a few hours every week", v9: "5+ hours a week").
-- Ramp's outbound playbook ranks offers make money > save money > save time > lower risk, and
-- tests one variable at a time: identical email, only the offer line changes. v10 is v7 word for
-- word with the offer line swapped for the free Card Fee Check, described only in the words of
-- wexadvisory.com/card-fee-check. The opening still names {{pain_signal}}, so the live follow-ups
-- ("Following up on my note about {{pain_signal}}") stay coherent.
-- v7, v9 and v10 then rotate at random, about a third each. Retire v10 the same way as v8 (024)
-- if it does not beat v7 on replies.
-- Gate to decide before applying: the Card Fee Check has not yet passed its real-statement gate
-- (5+ real statements checked by hand). Every report from a reply is checked by hand before it goes out.
INSERT INTO templates (type, variant, subject, body_html, is_plain_text, active) VALUES
('initial', 10, 'question about {{business_name}}',
'Hi {{contact_name}},

My guess is that a few hours every week at {{business_name}} still go to {{pain_signal}}.

Something quicker first, though: if you take card payments, send me 1 to 3 recent processing statements and I''ll tell you in plain English whether your rate is fair and which printed fees to question. If it isn''t fair, you get a ready letter to send your processor. It''s free, and I sell no processing.

Reply "yes" and I''ll tell you how to send them.

Max Wexley
Wex Advisory, New York
(224) 247-1940
Wex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207

Not the right person, or not interested? Reply "no" and I won''t follow up.',
true, true)
ON CONFLICT (type, variant) DO NOTHING;

-- Follow-ups are picked at random, independent of the first email. followup1 v6 says "I offered
-- to send two or three specific ways to automate {{pain_signal}}", which is false after v10
-- (verifier, 11-25). Retire it, never delete (email_log keeps every sent body), and add v7,
-- which is true after v7, v9 or v10.
UPDATE templates SET active = false
WHERE type = 'followup1' AND variant = 6;
INSERT INTO templates (type, variant, subject, body_html, is_plain_text, active) VALUES
('followup1', 7, 'one more on {{business_name}}',
'Hi {{contact_name}},

Quick follow-up on my note about {{pain_signal}} at {{business_name}}.

The offer stands, it''s free and there is no call involved. Reply "yes" and I''ll send it this week.

Max Wexley
Wex Advisory, New York
(224) 247-1940
Wex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207

Not interested? Reply "no" and I won''t follow up.',
true, true)
ON CONFLICT (type, variant) DO NOTHING;

-- Check: initials v7, v9, v10 active; followup1 v5 and v7 active, v6 inactive.
SELECT type, variant, active, left(body_html, 90) AS opening
FROM templates
WHERE (type = 'initial' AND active) OR (type = 'followup1' AND variant IN (5, 6, 7))
ORDER BY type, variant;
