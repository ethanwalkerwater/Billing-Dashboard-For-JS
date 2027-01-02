begin;

-- 视图以所有者权限读表，保留规划评价隔离。自动定稿和历史定稿没有 published_at。
create or replace view public.feedback_score_summaries with (security_barrier = true) as
  select course_month, status, source, teachers,
         case when (select public.is_feedback_detail()) then stats else stats - 'unmappedScoreTexts' end as stats,
         error, case when (select public.is_feedback_detail()) then inputs_hash end as inputs_hash,
         computed_at, case when (select public.is_feedback_detail()) then preferences end as preferences,
         published_at, published_by
  from public.feedback_score_results
  where (select public.is_feedback_admin()) and (select public.course_feedback_allowed())
    and ((select public.is_feedback_detail()) or (status = 'final' and error is null));

create or replace view public.feedback_sync_times with (security_barrier = true) as
  select kind, month, row_count, synced_at
  from public.feedback_source_snapshots
  where (select public.is_feedback_detail()) and (select public.course_feedback_allowed());

-- 任务带学生链接、提交时间及答卷 ID，审计、别名、感谢记录也能还原提交动态。
do $$ declare t text; begin
  foreach t in array array['feedback_tasks','feedback_responses','feedback_sync_runs','feedback_audit_logs',
                           'feedback_qr_batches','feedback_name_aliases','feedback_thanks_records'] loop
    execute format('drop policy if exists feedback_detail_only on public.%I', t);
    execute format('create policy feedback_detail_only on public.%I as restrictive for all to authenticated
      using ((select public.is_feedback_detail())) with check ((select public.is_feedback_detail()))', t);
  end loop;
end $$;

-- 课程设定会触发重算。老师保留查看权限。
alter policy feedback_course_type_rules_admin_all on public.feedback_course_type_rules
  using ((select public.is_feedback_detail())) with check ((select public.is_feedback_detail()));
drop policy if exists feedback_course_type_read on public.feedback_course_type_rules;
create policy feedback_course_type_read on public.feedback_course_type_rules for select to authenticated
  using ((select public.is_feedback_admin()));

commit;
