#!/usr/bin/env bash
# 仅本机临时 PostgreSQL；不读取 server.env、不连接 CloudBase。
set -euo pipefail
cd "$(dirname "$0")/.."
pg_data="$(mktemp -d /private/tmp/planner-eval-pg.XXXXXX)"
initdb -D "$pg_data" -A trust -U postgres -E UTF8 --no-locale >/dev/null
trap 'pg_ctl -D "$pg_data" -m immediate stop >/dev/null 2>&1 || true' EXIT
pg_ctl -D "$pg_data" -l "$pg_data/server.log" -o "-k $pg_data -c listen_addresses='' -p 55439" start >/dev/null
export PGHOST="$pg_data" PGPORT=55439 PGUSER=postgres PGDATABASE=postgres
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create function auth.uid() returns text language sql stable as $$select current_setting('request.jwt.claim.sub', true)$$;
grant usage on schema public, auth to authenticated, service_role;
grant execute on function auth.uid() to authenticated, service_role;
create table planning_members (user_id text primary key, name text, active boolean, is_super boolean);
insert into planning_members values ('fs_owner','徐翰超',true,true), ('fs_bao','包天翊',true,false);
create function planning_is_super() returns boolean language sql stable as $$select true$$;
create table feedback_admins (user_id text primary key, active boolean, display_name text);
insert into feedback_admins values ('fs_owner',true,'徐翰超'),('fs_bao',true,'包天翊'),('fs_other',true,'Other'),('fs_only',true,'Only planner evaluation');
create function is_feedback_admin() returns boolean language sql stable security definer as $$
  select exists (select 1 from feedback_admins where user_id=auth.uid() and active)
$$;
create table feedback_tasks (value text);
insert into feedback_tasks values ('private course feedback');
alter table feedback_tasks enable row level security;
create policy existing_feedback_access on feedback_tasks for all to authenticated using (is_feedback_admin()) with check (is_feedback_admin());
grant select, update on feedback_tasks to authenticated;
create table other_service_records (value text);
insert into other_service_records values ('other app');
alter table other_service_records enable row level security;
create policy existing_other_access on other_service_records for select to authenticated using (is_feedback_admin());
grant select on other_service_records to authenticated;
SQL
psql -X -v ON_ERROR_STOP=1 -q -f migrations/20261110_planner_eval.sql
psql -X -v ON_ERROR_STOP=1 -q -f migrations/20261111_planner_eval_isolated_login.sql
# 11-11 之后才建的感谢记录表、按建表人权限读的评分视图（照主目录 202611110001 / 202611230002 的写法），再补 202612040001
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
create table feedback_thanks_records (value text);
insert into feedback_thanks_records values ('thanks');
alter table feedback_thanks_records enable row level security;
create policy feedback_thanks_records_team on feedback_thanks_records for all to authenticated using (is_feedback_admin());
grant select, update on feedback_thanks_records to authenticated;
create table feedback_thanks_gifts (value text);
insert into feedback_thanks_gifts values ('gift');
alter table feedback_thanks_gifts enable row level security;
create policy feedback_thanks_gifts_team on feedback_thanks_gifts for all to authenticated using (is_feedback_admin());
grant select on feedback_thanks_gifts to authenticated;
create table feedback_score_results (course_month text, status text, source text, teachers jsonb, stats jsonb, error text, inputs_hash text,
  computed_at timestamptz, preferences jsonb, published_at timestamptz, published_by text);
insert into feedback_score_results (course_month) values ('2026-11');
create table feedback_source_snapshots (kind text, month text, row_count integer, synced_at timestamptz);
insert into feedback_source_snapshots values ('tasks','2026-11',1,now());
create view feedback_score_summaries as select course_month, status, source, teachers, stats, error, inputs_hash, computed_at, preferences, published_at, published_by
  from feedback_score_results where (select is_feedback_admin());
create view feedback_sync_times as select kind, month, row_count, synced_at from feedback_source_snapshots where (select is_feedback_admin());
grant select on feedback_score_summaries, feedback_sync_times to authenticated;
SQL
psql -X -v ON_ERROR_STOP=1 -q -f migrations/202612040001_thanks_feedback_boundary.sql
psql -X -v ON_ERROR_STOP=1 -q -f migrations/202612040001_thanks_feedback_boundary.sql  # 可重复执行
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
insert into planner_eval_admins (user_id,name,active,can_manage,feedback_access) values ('fs_only','Only planner evaluation',true,false,false);
insert into planner_eval_tasks (task_id, eval_month, student_id, student_name, planner_user_id, planner_name)
values ('task','2026-11','00000000-0000-0000-0000-000000000001','Fixture','fs_teacher','Teacher');
create function assert_count(query text, expected integer) returns void language plpgsql as $$
declare actual integer; begin
  execute 'select count(*) from (' || query || ') as test' into actual;
  if actual <> expected then raise exception 'Expected %, got %: %', expected, actual, query; end if;
end $$;
grant execute on function assert_count(text,integer) to authenticated, service_role;
set role authenticated;
set request.jwt.claim.sub='fs_bao';
select assert_count('select * from feedback_tasks',1);
select assert_count('select * from planner_eval_tasks',1);
select assert_count('select * from feedback_thanks_records',1);
select assert_count('select * from feedback_thanks_gifts',1);
select assert_count('select * from feedback_score_summaries',1);
select assert_count('select * from feedback_sync_times',1);
set request.jwt.claim.sub='fs_only';
select assert_count('select * from feedback_tasks',0);
select assert_count('select * from planner_eval_tasks',1);
select assert_count('select * from feedback_thanks_records',0);
select assert_count('select * from feedback_thanks_gifts',0);
select assert_count('select * from feedback_score_summaries',0);
select assert_count('select * from feedback_sync_times',0);
update feedback_thanks_records set value='must not write';
select assert_count('select * from other_service_records',1);
update feedback_tasks set value='must not write';
set request.jwt.claim.sub='pe_only';
select assert_count('select * from feedback_tasks',0);
select assert_count('select * from planner_eval_tasks',1);
do $$ begin
  begin perform * from planner_eval_admins; raise exception 'Admin table must not be readable';
  exception when insufficient_privilege then null; end;
end $$;
set request.jwt.claim.sub='fs_owner';
select assert_count('select * from feedback_tasks',1);
select assert_count('select * from planner_eval_tasks',1);
set request.jwt.claim.sub='fs_other';
select assert_count('select * from feedback_tasks',1);
select assert_count('select * from planner_eval_tasks',0);
set request.jwt.claim.sub='pe_unknown';
select assert_count('select * from feedback_tasks',0);
select assert_count('select * from planner_eval_tasks',0);
reset role;
update planner_eval_admins set active=false where user_id='fs_only';
set role authenticated;
set request.jwt.claim.sub='pe_only';
select assert_count('select * from planner_eval_tasks',0);
set request.jwt.claim.sub='fs_bao';
select assert_count('select * from feedback_tasks',1);
select assert_count('select * from planner_eval_tasks',1);
set request.jwt.claim.sub='fs_only';
select assert_count('select * from feedback_tasks',0);
reset role;
set role service_role;
select assert_count('select * from course_feedback_admin_access where user_id=''fs_only''',0);
select assert_count('select * from course_feedback_admin_access where user_id=''fs_owner''',1);
select assert_count('select * from course_feedback_admin_access where user_id=''fs_bao''',1);
reset role;
do $$ begin
  if (select value from feedback_tasks) <> 'private course feedback' then raise exception 'Blocked update modified feedback'; end if;
  if (select value from feedback_thanks_records) <> 'thanks' then raise exception 'Blocked update modified thanks'; end if;
end $$;
SQL
printf 'PASS: PostgreSQL migrations, old/new login RLS, thanks tables + score views boundary, revocation, blocked writes, API authorization view, other app permissions\n'

# 在同一临时实例的独立库跑授课反馈全量迁移，避免用假表验证老师权限。
createdb course_feedback
export PGDATABASE=course_feedback
psql -X -v ON_ERROR_STOP=1 -q <<'SQL'
create schema auth;
create function auth.uid() returns text language sql stable as $$select current_setting('request.jwt.claim.sub', true)$$;
grant usage on schema public, auth to authenticated, service_role;
alter default privileges in schema public grant all on tables to service_role;
create table planning_members (user_id text primary key, name text, active boolean, is_super boolean);

create function planning_is_super() returns boolean language sql stable as $$select false$$;
SQL
psql -X -d postgres -c 'copy planning_members to stdout' | psql -X -v ON_ERROR_STOP=1 -q -c 'copy planning_members from stdin'
for file in migrations/*.sql; do
  psql -X -v ON_ERROR_STOP=1 -q -f "$file"
done
psql -X -v ON_ERROR_STOP=1 -q -f migrations/202701020001_score_privacy.sql \
  -f tests/score-privacy.sql -f tests/feedback-thanks.sql -f tests/feedback-thanks-native.sql
printf 'PASS: score privacy, teacher/admin, draft → final, thanks and native submission\n'
