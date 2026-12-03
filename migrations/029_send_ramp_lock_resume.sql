-- 029: run lock (two overlapping send runs must never both send) and resume point (after a resume, only problems
-- newer than it count, so an old bounce or complaint can't re-pause forever). Safe to re-run.
alter table send_ramp add column if not exists run_lock_at timestamptz;
alter table send_ramp add column if not exists resumed_at timestamptz;
select id, stage, stage_started_on, paused_at, run_lock_at, resumed_at from send_ramp;
