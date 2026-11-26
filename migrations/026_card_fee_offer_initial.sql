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

-- Check: v7, v9 and v10 are the active initials.
SELECT type, variant, active, left(body_html, 90) AS opening
FROM templates
WHERE type = 'initial' AND active
ORDER BY variant;
