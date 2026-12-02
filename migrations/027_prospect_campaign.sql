-- 027: campaign label per prospect, so results can be compared by campaign (Notion "Campaigns" table).
-- NULL = the automated cold-email sequence. Hand-sent Gmail pitches (notes start "[manual-gmail") get a name
-- that matches the Notion CRM "Project" option. Safe to re-run.
alter table prospects add column if not exists campaign text;

update prospects set campaign = 'SEO pitch'
  where notes like '[manual-gmail%' and campaign is null
    and business_name in ('Reddy Care Physical & Occupational Therapy', 'FitBodyNation', 'Elvin''s Barber shop');

update prospects set campaign = 'Invoice chasing'
  where notes like '[manual-gmail%' and campaign is null
    and business_name in ('Luvc Creative', 'July Digital Studio');

update prospects set campaign = 'ChatGPT agent'
  where notes like '[manual-gmail%' and campaign is null
    and business_name in ('NOPALERA', 'Ame & Lulu', 'Belyn Key', 'birddogs', 'Chunks Hair Accessories');

update prospects set campaign = 'Weekly Money Report'
  where notes like '[manual-gmail%' and campaign is null
    and initial_sent_at >= '2026-12-01';

-- Read back: every hand-sent row must have a campaign (expect 21 rows, 0 with NULL).
select campaign, count(*) from prospects where notes like '[manual-gmail%' group by campaign order by campaign;
