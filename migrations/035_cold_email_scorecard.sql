-- 035: data for the Monday cold-email scorecard (aios SCORECARD GO, Max approved 2026-12-09).
-- aios worksheet: state/worksheets/cold-email-scorecard-2026-12-09.md
-- Stores what the scorecard needs and nothing held it before. Safe to re-run.

-- Which Apollo keyword found the prospect (weekly job writes it; older rows backfilled from notes).
alter table prospects add column if not exists source_keyword text;
update prospects set source_keyword = substring(notes from 'keyword "([^"]+)"')
 where source_keyword is null and notes like '[weekly prospecting%' and notes ~ 'keyword "[^"]+"';

-- What the reply meant. Set by reply-scan (code for opt-outs, Claude Haiku otherwise); null = not tagged.
-- 'unclear' = the model could not tell; Max reads it. Max's Notion stage overrides at report time (crm_stage).
alter table prospects add column if not exists reply_category text;
alter table prospects add column if not exists reply_tagged_by text;   -- rule | haiku
alter table prospects add column if not exists reply_snippet text;     -- the text that was tagged (Gmail snippet)
do $$ begin
  alter table prospects add constraint prospects_reply_category_check
    check (reply_category is null or reply_category in ('interested','not_interested','wrong_person','auto_reply','unclear'));
exception when duplicate_object then null; end $$;

-- Max's stage from the Notion CRM, copied back by the daily CRM sync. Only prospects with a Notion row have one.
alter table prospects add column if not exists crm_stage text;

-- The opener the email actually used. The finding on the prospect is re-checked over time, so it is copied at send.
alter table email_log add column if not exists finding_kind text;
update email_log e set finding_kind = p.finding_kind
  from prospects p
 where e.prospect_id = p.id and e.finding_kind is null and p.campaign = 'Shopify brands'
   and e.template_type = 'initial' and e.status in ('sent','bounced');

-- One row per weekly prospecting run: drop reasons and final-review numbers (were only in the Saturday email).
create table if not exists prospecting_run (
  id              bigserial primary key,
  ran_at          timestamptz not null default now(),
  campaign        text not null,
  searches        int not null,
  added           int not null,
  queued_after    int,
  reasons         jsonb not null default '{}'::jsonb,
  judge_calls     int not null default 0,
  judge_rejected  int not null default 0,
  reveals         int not null default 0,
  hunter_left     int,
  firecrawl_left  int
);

-- Read back.
select column_name, table_name from information_schema.columns
 where (table_name = 'prospects' and column_name in ('source_keyword','reply_category','reply_tagged_by','reply_snippet','crm_stage'))
    or (table_name = 'email_log' and column_name = 'finding_kind')
 order by 2, 1;
select count(*) filter (where source_keyword is not null) as keyword_rows from prospects;
select finding_kind, count(*) from email_log where finding_kind is not null group by 1;
select count(*) as runs from prospecting_run;
