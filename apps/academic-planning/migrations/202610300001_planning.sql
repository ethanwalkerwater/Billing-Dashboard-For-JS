-- 学业规划。浏览器用 rdb()（PostgREST）直连，RLS 只放行 planning_members 里开通了的人；
-- 谁都能改任务（用留痕代替锁权限），改动由触发器写进 planning_logs，前端绕不过。
-- 云函数 planning-api 用 service_role：申请开通、文件签名、飞书督促。
begin;

create table if not exists public.planning_members (
  user_id text primary key,              -- CloudBase 用户 ID（飞书登录后的 fs_xxx），和 feedback_admins.user_id 一致
  name text not null,
  role text check (role in ('planner', 'admin')),  -- null = 还没开通
  is_super boolean not null default false,
  active boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.planning_students (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) > 0),
  grade text not null default '',
  sys text not null default '',
  school text not null default '',
  target text not null default '',
  season text not null default '',
  parent text not null default '',
  phone text not null default '',
  planner_id text references public.planning_members (user_id),
  targets jsonb not null default '{}',   -- {"雅思": "7.0"}
  intake jsonb not null default '{}',    -- 建档访谈原样存
  created_by text not null default 'system',
  created_at timestamptz not null default now()
);

create table if not exists public.planning_tasks (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.planning_students (id),
  parent_id uuid references public.planning_tasks (id),
  is_project boolean not null default false,
  title text not null check (length(btrim(title)) > 0),
  owner text,                            -- 成员 user_id，或 'stu' / 'par'，null = 未指定
  due date,
  est boolean not null default false,    -- 预估日期（模板生成，只到月）
  note text not null default '',
  pushed int not null default 0,         -- 截止往后推的次数，触发器维护
  done_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_by text not null default 'system',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists planning_tasks_student_idx on public.planning_tasks (student_id);
create index if not exists planning_tasks_parent_idx on public.planning_tasks (parent_id);

create table if not exists public.planning_logs (
  id bigint generated always as identity primary key,
  student_id uuid not null references public.planning_students (id),
  task_id uuid references public.planning_tasks (id),
  actor text not null,
  kind text not null,                    -- create done undo push edit cancel restore comment urge file plain
  data jsonb not null default '{}',      -- edit: {field, from, to}；push: {from, to}；comment: {text}
  created_at timestamptz not null default now()
);
create index if not exists planning_logs_student_idx on public.planning_logs (student_id, id);

create table if not exists public.planning_files (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.planning_students (id),
  task_id uuid references public.planning_tasks (id),
  category text not null default '其他',
  name text not null,
  path text not null,                    -- Storage 桶 planning 里的对象名
  size bigint not null default 0,
  mime text not null default '',
  note text not null default '',
  created_by text not null default 'system',
  created_at timestamptz not null default now()
);

create table if not exists public.planning_records (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.planning_students (id),
  type text not null check (type in ('标化', '校内', '奖项', '活动')),
  name text not null,
  date date,
  total text not null default '',
  level text not null default '',
  rows jsonb not null default '[]',      -- [["听力","7.0"], ...]
  file_id uuid references public.planning_files (id) on delete set null,
  created_by text not null default 'system',
  created_at timestamptz not null default now()
);

-- ---------- 身份 ----------
create or replace function public.planning_is_member()
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (select 1 from public.planning_members where user_id = (select auth.uid()) and active and role is not null);
$$;
create or replace function public.planning_is_super()
returns boolean language sql stable security definer set search_path = public, auth as $$
  select exists (select 1 from public.planning_members where user_id = (select auth.uid()) and active and is_super);
$$;
revoke all on function public.planning_is_member() from public;
revoke all on function public.planning_is_super() from public;
grant execute on function public.planning_is_member() to authenticated, service_role;
grant execute on function public.planning_is_super() to authenticated, service_role;

-- created_by 一律取登录身份，客户端传了也不算
create or replace function public.planning_stamp()
returns trigger language plpgsql security definer set search_path = public, auth as $$
begin
  new.created_by := coalesce((select auth.uid()), 'system');
  return new;
end;
$$;

-- ---------- 任务留痕 ----------
create or replace function public.planning_task_before()
returns trigger language plpgsql as $$
begin
  if new.due is distinct from old.due then
    new.est := false;
    if old.due is not null and new.due is not null and new.due > old.due then
      new.pushed := old.pushed + 1;
    end if;
  else
    new.pushed := old.pushed;
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.planning_task_after()
returns trigger language plpgsql security definer set search_path = public, auth as $$
declare
  who text := coalesce((select auth.uid()), 'system');
  sid uuid := new.student_id;
begin
  if tg_op = 'INSERT' then
    insert into public.planning_logs (student_id, task_id, actor, kind) values (sid, new.id, who, 'create');
    return new;
  end if;
  if new.title is distinct from old.title then
    insert into public.planning_logs (student_id, task_id, actor, kind, data) values (sid, new.id, who, 'edit', jsonb_build_object('field', 'title', 'from', old.title, 'to', new.title));
  end if;
  if new.owner is distinct from old.owner then
    insert into public.planning_logs (student_id, task_id, actor, kind, data) values (sid, new.id, who, 'edit', jsonb_build_object('field', 'owner', 'from', old.owner, 'to', new.owner));
  end if;
  if new.parent_id is distinct from old.parent_id then
    insert into public.planning_logs (student_id, task_id, actor, kind, data) values (sid, new.id, who, 'edit', jsonb_build_object('field', 'parent', 'from', old.parent_id, 'to', new.parent_id));
  end if;
  if new.student_id is distinct from old.student_id then
    insert into public.planning_logs (student_id, task_id, actor, kind, data) values (sid, new.id, who, 'edit', jsonb_build_object('field', 'student', 'from', old.student_id, 'to', new.student_id));
    -- 项目换学生，下面的任务跟着走
    update public.planning_tasks set student_id = new.student_id where parent_id = new.id and student_id is distinct from new.student_id;
  end if;
  if new.due is distinct from old.due then
    insert into public.planning_logs (student_id, task_id, actor, kind, data)
    values (sid, new.id, who, case when new.pushed > old.pushed then 'push' else 'edit' end, jsonb_build_object('field', 'due', 'from', old.due, 'to', new.due));
  end if;
  if new.done_at is distinct from old.done_at then
    insert into public.planning_logs (student_id, task_id, actor, kind, data)
    values (sid, new.id, who, case when new.done_at is null then 'undo' else 'done' end, case when new.done_at is null then '{}'::jsonb else jsonb_build_object('note', new.note) end);
  end if;
  if new.cancelled_at is distinct from old.cancelled_at then
    insert into public.planning_logs (student_id, task_id, actor, kind, data)
    values (sid, new.id, who, case when new.cancelled_at is null then 'restore' else 'cancel' end, jsonb_build_object('reason', new.cancel_reason));
  end if;
  return new;
end;
$$;

drop trigger if exists planning_students_stamp on public.planning_students;
create trigger planning_students_stamp before insert on public.planning_students for each row execute function public.planning_stamp();
drop trigger if exists planning_tasks_stamp on public.planning_tasks;
create trigger planning_tasks_stamp before insert on public.planning_tasks for each row execute function public.planning_stamp();
drop trigger if exists planning_files_stamp on public.planning_files;
create trigger planning_files_stamp before insert on public.planning_files for each row execute function public.planning_stamp();
drop trigger if exists planning_records_stamp on public.planning_records;
create trigger planning_records_stamp before insert on public.planning_records for each row execute function public.planning_stamp();
drop trigger if exists planning_tasks_before on public.planning_tasks;
create trigger planning_tasks_before before update on public.planning_tasks for each row execute function public.planning_task_before();
drop trigger if exists planning_tasks_after on public.planning_tasks;
create trigger planning_tasks_after after insert or update on public.planning_tasks for each row execute function public.planning_task_after();

-- ---------- 权限 ----------
alter table public.planning_members enable row level security;
alter table public.planning_students enable row level security;
alter table public.planning_tasks enable row level security;
alter table public.planning_logs enable row level security;
alter table public.planning_files enable row level security;
alter table public.planning_records enable row level security;

revoke all on public.planning_members, public.planning_students, public.planning_tasks, public.planning_logs, public.planning_files, public.planning_records from anon;
grant select, update on public.planning_members to authenticated;
grant select, insert, update on public.planning_students, public.planning_tasks to authenticated;
grant select, insert on public.planning_logs to authenticated;
grant select, insert, update, delete on public.planning_files, public.planning_records to authenticated;

drop policy if exists planning_members_read on public.planning_members;
create policy planning_members_read on public.planning_members for select to authenticated
  using (user_id = (select auth.uid()) or (select public.planning_is_member()));
-- 开通、改身份、停用只有超级管理员能做
drop policy if exists planning_members_super on public.planning_members;
create policy planning_members_super on public.planning_members for update to authenticated
  using ((select public.planning_is_super())) with check ((select public.planning_is_super()));

drop policy if exists planning_students_all on public.planning_students;
create policy planning_students_all on public.planning_students for all to authenticated
  using ((select public.planning_is_member())) with check ((select public.planning_is_member()));
drop policy if exists planning_tasks_all on public.planning_tasks;
create policy planning_tasks_all on public.planning_tasks for all to authenticated
  using ((select public.planning_is_member())) with check ((select public.planning_is_member()));
drop policy if exists planning_files_all on public.planning_files;
create policy planning_files_all on public.planning_files for all to authenticated
  using ((select public.planning_is_member())) with check ((select public.planning_is_member()));
drop policy if exists planning_records_all on public.planning_records;
create policy planning_records_all on public.planning_records for all to authenticated
  using ((select public.planning_is_member())) with check ((select public.planning_is_member()));

drop policy if exists planning_logs_read on public.planning_logs;
create policy planning_logs_read on public.planning_logs for select to authenticated
  using ((select public.planning_is_member()));
-- 浏览器只能以自己的名义写评论、附件记录和建档记录；其余由触发器和云函数写
drop policy if exists planning_logs_insert on public.planning_logs;
create policy planning_logs_insert on public.planning_logs for insert to authenticated
  with check ((select public.planning_is_member()) and actor = (select auth.uid()) and kind in ('comment', 'file', 'plain'));

commit;

-- 第一位超级管理员（只需执行一次；之后在网页「老师」里开通别人）：
-- insert into public.planning_members (user_id, name, role, is_super, active)
-- select user_id, display_name, 'admin', true, true from public.feedback_admins where display_name = '徐翰超' and active
-- on conflict (user_id) do update set role = 'admin', is_super = true, active = true;
