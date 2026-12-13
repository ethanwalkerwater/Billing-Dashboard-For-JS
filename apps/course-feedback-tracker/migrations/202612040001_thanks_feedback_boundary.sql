-- 只开规划评价（planner_eval_admins.feedback_access=false）或 pe_ 会话，不能碰授课反馈数据。可重复执行。
-- 1. 11-11 的 course_feedback_boundary 只套在当时已有的 feedback_* 表上；11-23 新建的感谢记录两张表漏了（线上待执行）。
-- 2. 两个评分视图按建表人权限读、不受表 RLS 限制，要自己判断 course_feedback_allowed()。
--    线上已经是这样（feat/feedback-roles 的 202611120001 迁移跑过），但主目录的 202611110001 没写，这里补齐，按仓库重建也一致。
begin;
do $$ declare t text; begin
  foreach t in array array['feedback_thanks_gifts', 'feedback_thanks_records'] loop
    execute format('drop policy if exists course_feedback_boundary on public.%I', t);
    execute format('create policy course_feedback_boundary on public.%I as restrictive for all to authenticated using ((select public.course_feedback_allowed())) with check ((select public.course_feedback_allowed()))', t);
  end loop;
end $$;

create or replace view public.feedback_score_summaries as
  select course_month, status, source, teachers, stats, error, inputs_hash, computed_at, preferences, published_at, published_by
  from public.feedback_score_results
  where (select public.is_feedback_admin()) and (select public.course_feedback_allowed());

create or replace view public.feedback_sync_times as
  select kind, month, row_count, synced_at
  from public.feedback_source_snapshots
  where (select public.is_feedback_admin()) and (select public.course_feedback_allowed());
commit;
