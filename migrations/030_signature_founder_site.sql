-- 030: signature on all active plain-text templates (Max, 2026-12-03: "yes and yes" to the proposal).
--   before: Max Wexley / Wex Advisory, New York / (224) 247-1940 / postal address
--   after:  Max Wexley / Founder, Wex Advisory / wexadvisory.com | (224) 247-1940 / postal address
-- Text only: no logo or image (keeps every email text/plain). The postal address and opt-out line are unchanged.
-- Safe to re-run (matches only the old lines).
update templates
   set body_html = regexp_replace(body_html, E'Wex Advisory, New York\\r?\\n\\(224\\) 247-1940', E'Founder, Wex Advisory\nwexadvisory.com | (224) 247-1940')
 where active and is_plain_text and body_html ~ E'Wex Advisory, New York\\r?\\n\\(224\\) 247-1940';

-- Read back: every active template should have the new lines and none the old (expect 7 new, 0 old).
select count(*) filter (where body_html like '%Founder, Wex Advisory%wexadvisory.com | (224) 247-1940%') as new_signature,
       count(*) filter (where body_html like '%Wex Advisory, New York%') as old_signature,
       count(*) as active_templates
  from templates where active;
