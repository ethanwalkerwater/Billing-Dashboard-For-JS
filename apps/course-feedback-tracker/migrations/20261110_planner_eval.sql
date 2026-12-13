begin;

-- 规划老师月度评价（planner_eval_*）。授权只认 planning_is_super()，禁止用 is_feedback_admin()。

create table if not exists public.planner_eval_tasks (
  task_id text primary key,
  eval_month text not null check (eval_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  student_id uuid not null,
  student_name text not null,
  planner_user_id text not null,
  planner_name text not null,
  planner_role_snapshot text,
  parent_status text not null default 'unsent'
    check (parent_status in ('unsent', 'sent', 'completed', 'declined')),
  student_status text not null default 'unsent'
    check (student_status in ('unsent', 'sent', 'completed', 'declined')),
  parent_sent_at timestamptz,
  student_sent_at timestamptz,
  parent_response_id text,
  student_response_id text,
  frozen boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (eval_month, student_id, planner_user_id)
);

create index if not exists planner_eval_tasks_month_planner_idx
  on public.planner_eval_tasks (eval_month, planner_user_id);
create index if not exists planner_eval_tasks_month_parent_status_idx
  on public.planner_eval_tasks (eval_month, parent_status);
create index if not exists planner_eval_tasks_month_student_status_idx
  on public.planner_eval_tasks (eval_month, student_status);
create index if not exists planner_eval_tasks_month_frozen_idx
  on public.planner_eval_tasks (eval_month, frozen);

create table if not exists public.planner_eval_responses (
  response_record_id text primary key,
  form_side text not null check (form_side in ('parent', 'student')),
  eval_month text not null check (eval_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  task_id text references public.planner_eval_tasks(task_id) on delete set null,
  sync_status text not null check (sync_status in ('matched', 'duplicate', 'unlinked', 'exception')),
  exception_code text,
  planner_name_raw text,
  student_name_raw text,
  scores jsonb,
  comment text,
  tag_primary text,
  tag_secondary text,
  tag_updated_by text,
  tag_updated_at timestamptz,
  submitted_at timestamptz not null,
  payload_hash text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists planner_eval_responses_task_idx
  on public.planner_eval_responses (task_id, form_side, submitted_at desc);
create index if not exists planner_eval_responses_month_status_idx
  on public.planner_eval_responses (eval_month, sync_status);

create table if not exists public.planner_eval_bindings (
  response_record_id text primary key references public.planner_eval_responses(response_record_id) on delete cascade,
  task_id text not null references public.planner_eval_tasks(task_id) on delete cascade,
  form_side text not null check (form_side in ('parent', 'student')),
  actor text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.planner_eval_score_results (
  eval_month text primary key check (eval_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status text not null default 'draft' check (status in ('draft', 'final')),
  teachers jsonb not null default '[]'::jsonb,
  detail jsonb not null default '[]'::jsonb,
  stats jsonb not null default '{}'::jsonb,
  inputs_hash text,
  computed_at timestamptz not null default now()
);

-- 同月 generate/sync 占坑锁（S1）；status=running 时 unique(eval_month) 冲突即「进行中」
create table if not exists public.planner_eval_sync_runs (
  run_id text primary key,
  eval_month text not null check (eval_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  sync_type text not null check (sync_type in ('generate', 'sync')),
  status text not null check (status in ('running', 'completed', 'failed')),
  actor_id text,
  error_summary text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create unique index if not exists planner_eval_sync_runs_month_running_uidx
  on public.planner_eval_sync_runs (eval_month)
  where status = 'running';

alter table public.planner_eval_tasks enable row level security;
alter table public.planner_eval_responses enable row level security;
alter table public.planner_eval_bindings enable row level security;
alter table public.planner_eval_score_results enable row level security;
alter table public.planner_eval_sync_runs enable row level security;

revoke all on public.planner_eval_tasks from anon, authenticated;
revoke all on public.planner_eval_responses from anon, authenticated;
revoke all on public.planner_eval_bindings from anon, authenticated;
revoke all on public.planner_eval_score_results from anon, authenticated;
revoke all on public.planner_eval_sync_runs from anon, authenticated;

-- 浏览器只读：仅 planning_is_super()；写只走云函数 service_role
grant select on public.planner_eval_tasks to authenticated;
grant select on public.planner_eval_responses to authenticated;
grant select on public.planner_eval_bindings to authenticated;
grant select on public.planner_eval_score_results to authenticated;

create policy planner_eval_tasks_super_select
  on public.planner_eval_tasks for select to authenticated
  using ((select public.planning_is_super()));

create policy planner_eval_responses_super_select
  on public.planner_eval_responses for select to authenticated
  using ((select public.planning_is_super()));

create policy planner_eval_bindings_super_select
  on public.planner_eval_bindings for select to authenticated
  using ((select public.planning_is_super()));

create policy planner_eval_score_results_super_select
  on public.planner_eval_score_results for select to authenticated
  using ((select public.planning_is_super()));

grant select, insert, update, delete on public.planner_eval_tasks to service_role;
grant select, insert, update, delete on public.planner_eval_responses to service_role;
grant select, insert, update, delete on public.planner_eval_bindings to service_role;
grant select, insert, update, delete on public.planner_eval_score_results to service_role;
grant select, insert, update, delete on public.planner_eval_sync_runs to service_role;

commit;
