-- 028: send cold email from max@wexadvisory.com through the Gmail API, with a strict ramp (lib/send-ramp.ts).
-- email_log.gmail_thread_id: the Gmail thread of an initial email, so follow-ups reply inside it.
-- send_ramp: one row holding the ramp stage and any pause. Safe to re-run.
alter table email_log add column if not exists gmail_thread_id text;

create table if not exists send_ramp (
  id int primary key default 1 check (id = 1),
  stage int not null default 1 check (stage between 1 and 4),
  stage_started_on date not null default current_date,
  paused_at timestamptz,
  pause_reason text,
  updated_at timestamptz not null default now()
);
alter table send_ramp enable row level security; -- service role only

insert into send_ramp (id) values (1) on conflict (id) do nothing;

select * from send_ramp;
