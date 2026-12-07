-- 033: memory for the weekly Shopify prospecting job (scripts/weekly-shopify-prospecting.mts, Max 2026-12-06 "go").
-- One row per Apollo keyword search page, so the job never repeats a page and learns which keywords pay off:
-- a keyword whose last page produced no candidate is retired. Safe to re-run.
create table if not exists prospect_search_log (
  vertical   text not null,
  keyword    text not null,
  page       int  not null,
  ran_at     timestamptz not null default now(),
  founders   int  not null default 0, -- people returned by the search
  candidates int  not null default 0, -- stores that passed every check (clean finding, own brand, in season, right category)
  imported   int  not null default 0, -- founders added to the queue
  primary key (keyword, page)
);
select count(*) as rows from prospect_search_log;
