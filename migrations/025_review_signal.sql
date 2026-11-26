-- Migration 025 (2026-11-23): store the Google review complaint discovery found (X bookmark B-312).
-- Context: aios state/worksheets/outreach-review-signal-2026-11-23.md
--
-- Discovery now reads each business's Google reviews (at most 5, Places "most relevant").
-- When a 1-2 star review from the last 12 months says the business is slow to reply or
-- does not return calls, Haiku quotes it, code checks the quote is word for word, and the
-- prospect's fit_score gets +10. These columns keep that quote and its date so reply
-- rates can be compared for prospects with and without one.
-- Apply BEFORE deploying the code: auto-discover inserts both columns.
alter table prospects add column if not exists review_signal text;
alter table prospects add column if not exists review_signal_date date;

-- Check: both columns exist.
select column_name, data_type
from information_schema.columns
where table_name = 'prospects' and column_name in ('review_signal', 'review_signal_date')
order by column_name;
