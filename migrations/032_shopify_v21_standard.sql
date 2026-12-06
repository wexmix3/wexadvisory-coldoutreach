-- 032: Shopify brands v21 + generic sequence off (Max, 2026-12-05: "APPROVE" v21 at
-- https://claude.ai/artifact/A6HcLvQ2C5qDj57MdfG93a; "make my signature location New York City, NY", with the postal
-- address kept in the footer line because CAN-SPAM requires one). Standard: aios context/cold-email-standard.md.
-- Worksheet: aios state/worksheets/cold-email-standard-2026-12-05.md.
--
-- Apply AFTER the code that writes the v21 finding sentence ("Your X is sold out, and so are N other products on your
-- site.") is live and a catalog run has refreshed every finding. Sending stays paused (send_ramp) until a render of
-- every due email passes review. Safe to re-run.

-- Part A: the three v21 templates.
insert into templates (type, variant, campaign, is_plain_text, active, subject, body_html) values
('initial', 21, 'Shopify brands', true, false,
 'restocks at {{business_name}}',
 E'Hi {{contact_name}},\n\n{{finding}}\n\nSome of that may be on purpose. Is the rest hard to stay ahead of?\n\nI built a dashboard for another Shopify brand that pulls orders and stock each morning and emails the founders what needs attention. They run the business from it.\n\nWant to see what that morning email would look like for {{business_name}}? I''ll build one from your public store, free. Reply "yes".\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nNot the right person, or not interested? Reply "no" and I won''t follow up.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207'),
('followup1', 21, 'Shopify brands', true, false,
 'restocks at {{business_name}}',
 E'Hi {{contact_name}},\n\nFollowing up once. The offer: a free sample morning email for {{business_name}}, built from your public store, showing what sold out and which variants ran low. Reply "yes" and you''ll have it this week.\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nNot interested? Reply "no" and I won''t follow up.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207'),
('followup2', 21, 'Shopify brands', true, false,
 'restocks at {{business_name}}',
 E'Hi {{contact_name}},\n\nLast note from me. If you ever want that sample morning email for {{business_name}}, reply here.\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nReply "no" and you won''t hear from me again.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207')
on conflict (type, variant) do nothing;

-- Part B: v21 on; v20 off; every generic (campaign NULL) sequence template off. Never delete (email_log keeps bodies).
update templates set active = true  where variant = 21 and campaign = 'Shopify brands';
update templates set active = false where variant = 20 and campaign = 'Shopify brands';
update templates set active = false where campaign is null and type in ('initial', 'followup1', 'followup2') and active;

-- Part C: the 10 founders held at review (finding could be deliberate or the example is merch). status 'held' is never
-- queried by any send path. Release one with: update prospects set status = 'queued' where id = '...';
update prospects
set status = 'held',
    notes = trim(both E'\n' from coalesce(notes, '') || E'\n2026-12-05 held at v21 review: finding could be deliberate (off-season, merch, collab, most of catalog out) or contact risk.')
where campaign = 'Shopify brands' and status = 'queued'
  and business_name in ('Blacklabel Supplements', 'Earth Fed Muscle', 'HydroChic', 'Janji', 'Promix Nutrition', 'rabbit',
                        'Reprise Activewear', 'Saturday Swimwear', 'UXO Supplements', 'Year of Ours');

-- Read back: active sequence templates (expect only the 3 v21 rows) and campaign status counts (expect 9 queued, 10 held).
select type, variant, campaign, active from templates where active and type in ('initial', 'followup1', 'followup2') order by type, variant;
select status, count(*) from prospects where campaign = 'Shopify brands' group by status order by status;
