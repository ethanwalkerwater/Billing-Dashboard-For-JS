begin;

create table public.planner_eval_admins (
  user_id text primary key,
  name text not null,
  active boolean not null default true,
  can_manage boolean not null default false,
  feedback_access boolean not null default false,
  updated_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.planner_eval_admins enable row level security;
revoke all on public.planner_eval_admins from anon, authenticated;
grant select, insert, update, delete on public.planner_eval_admins to service_role;

-- 用户指定初始名单；两位保留原授课反馈权限，徐翰超维护管理员名单。
insert into public.planner_eval_admins (user_id, name, can_manage, feedback_access)
select user_id, name, name = '徐翰超', true
from (
  select user_id, name from public.planning_members where active
  union
  select user_id, display_name as name from public.feedback_admins where active
) staff
where name in ('徐翰超', '包天翊') and left(user_id, 3) = 'fs_';
do $$ begin
  if (select count(*) from public.planner_eval_admins) <> 2
     or (select count(*) from public.planner_eval_admins where can_manage) <> 1 then
    raise exception '请核对员工身份：徐翰超和包天翊必须各有一个有效飞书账号';
  end if;
end $$;

create or replace function public.planner_eval_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.planner_eval_admins
    where user_id = regexp_replace((select auth.uid())::text, '^pe_', 'fs_') and active
  );
$$;
revoke all on function public.planner_eval_is_admin() from public, anon;
grant execute on function public.planner_eval_is_admin() to authenticated;

alter policy planner_eval_tasks_super_select on public.planner_eval_tasks using ((select public.planner_eval_is_admin()));
alter policy planner_eval_responses_super_select on public.planner_eval_responses using ((select public.planner_eval_is_admin()));
alter policy planner_eval_bindings_super_select on public.planner_eval_bindings using ((select public.planner_eval_is_admin()));
alter policy planner_eval_score_results_super_select on public.planner_eval_score_results using ((select public.planner_eval_is_admin()));

-- 服务端仍一次查询校验账号，避免每次动作额外读一次权限表。
create view public.course_feedback_admin_access as
select f.user_id, f.active from public.feedback_admins f
where f.active and not exists (
  select 1 from public.planner_eval_admins p where p.user_id = f.user_id and not p.feedback_access
);
revoke all on public.course_feedback_admin_access from public, anon, authenticated;
grant select on public.course_feedback_admin_access to service_role;

-- 额外限制只加在授课反馈业务表；不改变其他应用共用的 feedback_admins / is_feedback_admin()。
create or replace function public.course_feedback_allowed() returns boolean
language sql stable security definer set search_path = public as $$
  select left((select auth.uid())::text, 3) <> 'pe_' and not exists (
    select 1 from public.planner_eval_admins where user_id = (select auth.uid())::text and not feedback_access
  );
$$;
revoke all on function public.course_feedback_allowed() from public, anon;
grant execute on function public.course_feedback_allowed() to authenticated;
-- shortcut: 只限制本次已有的 feedback_* 表，新反馈表迁移须追加同名 restrictive policy。
do $$ declare item record; begin
  for item in select tablename from pg_tables where schemaname = 'public'
    and tablename like 'feedback\_%' escape '\' and tablename <> 'feedback_admins'
  loop
    execute format('create policy course_feedback_boundary on public.%I as restrictive for all to authenticated using ((select public.course_feedback_allowed())) with check ((select public.course_feedback_allowed()))', item.tablename);
  end loop;
end $$;

commit;
