-- 031: Shopify brands campaign (Max, 2026-12-03: e-com first, a real finding per business, describe the RECO
-- work without naming the client). aios worksheet: state/worksheets/shopify-catalog-campaign-2026-12-03.md
--
-- Part A (safe any time, before the code deploys): columns.
--   prospects.finding*      the per-store catalog fact the first email quotes (lib/catalog-finding.ts)
--   templates.campaign      NULL = generic sequence; otherwise only sent to that campaign's prospects
alter table prospects add column if not exists finding text;
alter table prospects add column if not exists finding_kind text;          -- sold_out | sizes_out | none | no_catalog
alter table prospects add column if not exists finding_data jsonb;
alter table prospects add column if not exists finding_checked_at timestamptz;   -- last successful check
alter table prospects add column if not exists finding_attempted_at timestamptz; -- last attempt, ok or not (rotation)
alter table templates add column if not exists campaign text;

-- Part B: the three campaign templates, inserted INACTIVE. Activate only after the routing code is live
-- (statement at the bottom), so the old code never draws them for a generic prospect.
-- Variant 20 keeps them clear of the generic pool (v5-v10). Safe to re-run.
insert into templates (type, variant, campaign, is_plain_text, active, subject, body_html) values
('initial', 20, 'Shopify brands', true, false,
 'quick question about {{store_domain}}',
 E'Hi {{contact_name}},\n\nI ran a quick check on the {{business_name}} store this morning. {{finding}}\n\nSome of that is probably on purpose. If any of it is restock timing that lives in a spreadsheet or in someone''s head, that is the part I fix.\n\nFor another Shopify brand, I built the dashboard its two founders now run the business from every day. Orders and inventory sync from Shopify each morning, stock is valued at cost next to cash, and one email each morning lists what needs attention.\n\nWant the full list of what is sold out on {{store_domain}} right now, plus a short note on what I would set up for {{business_name}}? Reply "yes". No call needed.\n\nMax Wexley\nFounder, Wex Advisory\nwexadvisory.com | (224) 247-1940\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207\n\nNot the right person, or not interested? Reply "no" and I won''t follow up.'),
('followup1', 20, 'Shopify brands', true, false,
 'following up on {{store_domain}}',
 E'Hi {{contact_name}},\n\nQuick follow-up. The offer stands: reply "yes" and I will send this week''s list of sold-out products and sizes on {{store_domain}}, free.\n\nIf stock is not the headache at {{business_name}}, what is? One line back is enough.\n\nMax Wexley\nFounder, Wex Advisory\nwexadvisory.com | (224) 247-1940\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207\n\nNot interested? Reply "no" and I won''t follow up.'),
('followup2', 20, 'Shopify brands', true, false,
 'closing the loop on {{store_domain}}',
 E'Hi {{contact_name}},\n\nLast note from me. If restocking or reporting ever starts eating your week at {{business_name}}, reply here and I will pick it up.\n\nMax Wexley\nFounder, Wex Advisory\nwexadvisory.com | (224) 247-1940\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207\n\nReply "no" and you won''t hear from me again.')
on conflict (type, variant) do nothing;

-- Read back: 5 prospect columns + 1 template column; 3 campaign templates, all inactive.
select table_name, column_name from information_schema.columns
 where (table_name = 'prospects' and column_name like 'finding%') or (table_name = 'templates' and column_name = 'campaign')
 order by 1, 2;
select type, variant, campaign, active, is_plain_text from templates where campaign = 'Shopify brands' order by type;

-- ORDER MATTERS: do not import any prospect with campaign = 'Shopify brands' (scripts/import-shopify-brands.mjs --apply)
-- until the routing code is live: the old code would send them a generic email. The import script checks this.
-- AFTER the routing code is deployed (and Max approved the copy), activate:
-- update templates set active = true where campaign = 'Shopify brands';
