-- 034: Shopify follow-up 1 wording (Max, 2026-12-09: "yes FU1"). v21 said "showing what sold out and which variants ran
-- low": "variants" is Shopify jargon, and we can only see what is sold out, never what is "low". v22 names the same
-- offer in words we can stand behind. New variant (never edit a sent template: email_log keeps every sent body).
-- Safe to re-run.
insert into templates (type, variant, campaign, is_plain_text, active, subject, body_html) values
('followup1', 22, 'Shopify brands', true, false,
 'restocks at {{business_name}}',
 E'Hi {{contact_name}},\n\nFollowing up once. The offer: a free sample morning email for {{business_name}}, built from your public store, showing what sold out, product by product. Reply "yes" and you''ll have it this week.\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nNot interested? Reply "no" and I won''t follow up.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207')
on conflict (type, variant) do nothing;

update templates set active = true  where type = 'followup1' and variant = 22 and campaign = 'Shopify brands';
update templates set active = false where type = 'followup1' and variant = 21 and campaign = 'Shopify brands';

-- Read back: exactly one active template per type for the campaign (initial 21, followup1 22, followup2 21).
select type, variant, active from templates where campaign = 'Shopify brands' and active order by type;
