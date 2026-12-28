-- 菁仕老师收入详情（payroll）：上传文件元数据、云端配置/手填调整/排除老师、按月飞书表格导出记录。
-- 所有表开 RLS、不建 policy，浏览器 rdb() 读不到，全部经云函数 payroll-api（service_role + feedback_admins admin/super 校验）读写。
begin;

create table if not exists public.payroll_files (
  slot text not null check (slot in ('lessonFee', 'taxSocial', 'reimbursements', 'teacherScores')),
  scope text not null check (scope = 'global' or scope ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  file_name text not null,
  storage_path text not null,
  size_bytes bigint not null default 0,
  row_count integer not null default 0,
  summary text not null default '',
  uploaded_by text not null default '',
  uploaded_at timestamptz not null default now(),
  primary key (slot, scope)
);

create table if not exists public.payroll_state (
  id integer primary key check (id = 1),
  version integer not null default 1,
  base_salaries jsonb,
  base_salaries_source text not null default '',
  student_ownership jsonb,
  student_ownership_source text not null default '',
  parameters jsonb,
  parameters_source text not null default '',
  teacher_scores_by_month jsonb not null default '{}'::jsonb,
  teacher_score_sources_by_month jsonb not null default '{}'::jsonb,
  extra_adjustments jsonb not null default '{}'::jsonb,
  net_pay_adjustments jsonb not null default '{}'::jsonb,
  company_cost_adjustments jsonb not null default '{}'::jsonb,
  lesson_adjustments jsonb not null default '{}'::jsonb,
  hidden_teachers text[] not null default '{}',
  updated_by text not null default '',
  updated_at timestamptz not null default now()
);

alter table public.payroll_state add column if not exists version integer not null default 1;

insert into public.payroll_state (id) values (1) on conflict do nothing;

create table if not exists public.payroll_feishu_exports (
  month text primary key check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  spreadsheet_token text not null default '',
  url text not null default '',
  title text not null default '',
  status text not null default 'ready' check (status in ('exporting', 'ready', 'failed')),
  lock_id text not null default '',
  last_error text not null default '',
  teacher_count integer not null default 0,
  hidden_count integer not null default 0,
  exported_by text not null default '',
  exported_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.payroll_feishu_exports add column if not exists status text not null default 'ready';
alter table public.payroll_feishu_exports add column if not exists lock_id text not null default '';
alter table public.payroll_feishu_exports add column if not exists last_error text not null default '';
alter table public.payroll_feishu_exports add column if not exists updated_at timestamptz not null default now();

alter table public.payroll_files enable row level security;
alter table public.payroll_state enable row level security;
alter table public.payroll_feishu_exports enable row level security;

-- 原子抢占某工资月份的飞书导出互斥锁（先唯一键插入，冲突则行锁 FOR UPDATE 判定，彻底杜绝并发重复建表）
create or replace function public.payroll_acquire_export_lock(
  p_month text,
  p_lock_id text,
  p_actor text,
  p_recreate boolean default false,
  p_timeout_seconds integer default 360
)
returns table (
  acquired boolean,
  busy_by text,
  is_new boolean,
  spreadsheet_token text,
  url text,
  title text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.payroll_feishu_exports%rowtype;
  v_now timestamptz := now();
begin
  insert into public.payroll_feishu_exports (
    month, spreadsheet_token, url, title, status, lock_id, last_error, exported_by, exported_at, created_at, updated_at
  )
  values (
    p_month, '', '', '', 'exporting', p_lock_id, '', p_actor, v_now, v_now, v_now
  )
  on conflict (month) do nothing;

  select * into v_row
  from public.payroll_feishu_exports
  where month = p_month
  for update;

  if v_row.lock_id = p_lock_id and v_row.status = 'exporting' and v_row.spreadsheet_token = '' then
    return query select true, ''::text, true, ''::text, ''::text, ''::text, v_row.created_at;
    return;
  end if;

  if v_row.status = 'exporting'
     and v_row.updated_at > v_now - make_interval(secs => p_timeout_seconds) then
    return query select false, v_row.exported_by, false, v_row.spreadsheet_token, v_row.url, v_row.title, v_row.created_at;
    return;
  end if;

  update public.payroll_feishu_exports
  set status = 'exporting',
      lock_id = p_lock_id,
      last_error = '',
      exported_by = p_actor,
      updated_at = v_now
  where month = p_month;

  return query select
    true,
    ''::text,
    (v_row.spreadsheet_token = '' or p_recreate),
    case when p_recreate then ''::text else v_row.spreadsheet_token end,
    case when p_recreate then ''::text else v_row.url end,
    case when p_recreate then ''::text else v_row.title end,
    v_row.created_at;
end;
$$;

-- 原子提交评分 CSV 文件元数据与 payroll_state 当月评分（同一事务 + 乐观锁 version 校验）
create or replace function public.payroll_commit_score_file(
  p_scope text,
  p_file_name text,
  p_storage_path text,
  p_size_bytes bigint,
  p_row_count integer,
  p_summary text,
  p_actor text,
  p_scores jsonb,
  p_source_label text,
  p_expected_version integer
)
returns table (
  conflict boolean,
  current_version integer,
  updated_by text,
  old_storage_path text,
  uploaded_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state public.payroll_state%rowtype;
  v_old_path text := '';
  v_now timestamptz := now();
begin
  select * into v_state from public.payroll_state where id = 1 for update;
  if p_expected_version is null or v_state.version <> p_expected_version then
    return query select true, v_state.version, v_state.updated_by, ''::text, v_now;
    return;
  end if;

  select pf.storage_path into v_old_path
  from public.payroll_files pf
  where pf.slot = 'teacherScores' and pf.scope = p_scope;

  insert into public.payroll_files (
    slot, scope, file_name, storage_path, size_bytes, row_count, summary, uploaded_by, uploaded_at
  )
  values (
    'teacherScores', p_scope, p_file_name, p_storage_path, p_size_bytes, p_row_count, p_summary, p_actor, v_now
  )
  on conflict (slot, scope) do update set
    file_name = excluded.file_name,
    storage_path = excluded.storage_path,
    size_bytes = excluded.size_bytes,
    row_count = excluded.row_count,
    summary = excluded.summary,
    uploaded_by = excluded.uploaded_by,
    uploaded_at = excluded.uploaded_at;

  update public.payroll_state
  set version = v_state.version + 1,
      teacher_scores_by_month = jsonb_set(coalesce(teacher_scores_by_month, '{}'::jsonb), array[p_scope], p_scores, true),
      teacher_score_sources_by_month = jsonb_set(coalesce(teacher_score_sources_by_month, '{}'::jsonb), array[p_scope], to_jsonb(p_source_label), true),
      updated_by = p_actor,
      updated_at = v_now
  where id = 1;

  return query select false, v_state.version + 1, p_actor, coalesce(v_old_path, ''), v_now;
end;
$$;

-- 原子删除评分 CSV 文件元数据与 payroll_state 当月评分（同一事务 + 乐观锁 version 校验）
create or replace function public.payroll_delete_score_file(
  p_scope text,
  p_actor text,
  p_expected_version integer
)
returns table (
  conflict boolean,
  current_version integer,
  updated_by text,
  old_storage_path text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_state public.payroll_state%rowtype;
  v_old_path text := '';
  v_now timestamptz := now();
begin
  select * into v_state from public.payroll_state where id = 1 for update;
  if p_expected_version is null or v_state.version <> p_expected_version then
    return query select true, v_state.version, v_state.updated_by, ''::text;
    return;
  end if;

  select pf.storage_path into v_old_path
  from public.payroll_files pf
  where pf.slot = 'teacherScores' and pf.scope = p_scope;

  delete from public.payroll_files where slot = 'teacherScores' and scope = p_scope;

  update public.payroll_state
  set version = v_state.version + 1,
      teacher_scores_by_month = coalesce(teacher_scores_by_month, '{}'::jsonb) - p_scope,
      teacher_score_sources_by_month = coalesce(teacher_score_sources_by_month, '{}'::jsonb) - p_scope,
      updated_by = p_actor,
      updated_at = v_now
  where id = 1;

  return query select false, v_state.version + 1, p_actor, coalesce(v_old_path, '');
end;
$$;

revoke all on function public.payroll_acquire_export_lock(text, text, text, boolean, integer) from public, anon, authenticated;
revoke all on function public.payroll_commit_score_file(text, text, text, bigint, integer, text, text, jsonb, text, integer) from public, anon, authenticated;
revoke all on function public.payroll_delete_score_file(text, text, integer) from public, anon, authenticated;

grant execute on function public.payroll_acquire_export_lock(text, text, text, boolean, integer) to service_role;
grant execute on function public.payroll_commit_score_file(text, text, text, bigint, integer, text, text, jsonb, text, integer) to service_role;
grant execute on function public.payroll_delete_score_file(text, text, integer) to service_role;

commit;
