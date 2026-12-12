-- 036: "Hiring service firms" campaign, variant 23 (Max, 2026-12-11, aios CLAUDE APPS GO: "yes option A with three
-- firms line"). 5-15 person US service firms with an open admin/bookkeeper job posting. The first email quotes two
-- duties word for word from the firm's live posting (lib/job-posting.ts) and offers one tool, free, in 7 days.
-- Standard: aios context/cold-email-standard.md. Worksheet: aios state/worksheets/hiring-campaign-2026-12-11.md.
--
-- Part A inserts the templates INACTIVE. Run Part B only after: the /api/hiring-findings code is deployed, Max has
-- approved the rendered emails, and scripts/import-hiring-firms.mjs --apply has loaded the prospects. Safe to re-run.

-- Part A: the three v23 templates, inactive.
insert into templates (type, variant, campaign, is_plain_text, active, subject, body_html) values
('initial', 23, 'Hiring service firms', true, false,
 'before your new hire starts',
 E'Hi {{contact_name}},\n\n{{finding}}\n\nBefore your new hire starts, a tool could take either one off their plate.\n\nFor a coworking operator, I built a tool that turns a raw export into their finished monthly report.\n\nWant me to build a tool for {{business_name}} that does one of them, free, in 7 days? You keep it. I''m doing this for three firms this month. Reply "yes".\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nNot the right person, or not interested? Reply "no" and I won''t follow up.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207'),
('followup1', 23, 'Hiring service firms', true, false,
 'before your new hire starts',
 E'Hi {{contact_name}},\n\nFollowing up once. The offer still holds: one tool for {{business_name}} that does one of the tasks from your job posting, free, in 7 days, and you keep it. You show me the task once and I do the rest. Reply "yes".\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nNot interested? Reply "no" and I won''t follow up.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207'),
('followup2', 23, 'Hiring service firms', true, false,
 'before your new hire starts',
 E'Hi {{contact_name}},\n\nLast note from me. If you want one free tool for {{business_name}}, built in 7 days around a task from your job posting, reply "yes".\n\nMax Wexley\nFounder, Wex Advisory\nNew York City, NY\nwexadvisory.com | (224) 247-1940\n\nReply "no" and you won''t hear from me again.\nWex Advisory LLC, 418 Broadway, Ste N, Albany, NY 12207')
on conflict (type, variant) do nothing;

-- Part B (after deploy + Max's approval + import): turn the campaign on.
-- update templates set active = true where variant = 23 and campaign = 'Hiring service firms';

-- Read back: templates for the campaign, and prospect status counts.
select type, variant, active from templates where campaign = 'Hiring service firms' order by type;
select status, count(*) from prospects where campaign = 'Hiring service firms' group by status order by status;
