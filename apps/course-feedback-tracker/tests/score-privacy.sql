begin;
insert into feedback_admins(user_id,role) values ('fs_teacher','teacher'), ('fs_admin','admin'), ('fs_blocked','admin');
insert into planner_eval_admins(user_id,name,feedback_access) values ('fs_blocked','Planning',false);
insert into feedback_score_results(course_month,status,source,teachers,error) values
 ('2026-11','final','history','[{"responses":3}]',null),
 ('2026-12','draft','live','[{"responses":1,"overall":2}]',null),
 ('2026-10','final','live','[]','计算失败');
update feedback_score_results set stats='{"mergedRecords":3,"unmappedScoreTexts":{"raw":"private"}}', inputs_hash='private';
insert into feedback_source_snapshots(kind,month,csv,row_count) values ('feedback','2027-01','private',1);
insert into feedback_tasks(task_id,course_month,collection_month,student_record_id,student_name,teacher_source_name,teacher_canonical_name,public_token)
values ('task','2026-12','2027-01','student','学生甲','教师甲','教师甲','token');
insert into feedback_responses(response_record_id,task_id,submitted_at,sync_status) values ('answer','task',now(),'matched');
insert into feedback_audit_logs(audit_id,action,task_id) values ('audit','response','task');
insert into feedback_sync_runs(run_id,sync_type,trigger_source,status) values ('run','responses','manual','completed');
insert into feedback_qr_batches(batch_id,collection_month,status) values ('batch','2027-01','completed');
insert into feedback_course_type_rules(course_type,is_course) values ('课',true);

set local role authenticated;
set local request.jwt.claim.sub='fs_teacher';
do $$ begin
  assert (select count(*) = 1 from feedback_score_summaries);
  assert (select teachers->0->>'responses' = '3' from feedback_score_summaries);
  assert (select stats = '{"mergedRecords":3}' and inputs_hash is null from feedback_score_summaries);
  assert not exists(select from feedback_score_results);
  assert not exists(select from feedback_source_snapshots);
  assert not exists(select from feedback_sync_times);
  assert not exists(select from feedback_tasks);
  assert not exists(select from feedback_responses);
  assert not exists(select from feedback_audit_logs);
  assert not exists(select from feedback_sync_runs);
  assert not exists(select from feedback_qr_batches);
  assert not exists(select from feedback_name_aliases);
  update feedback_course_type_rules set is_course=false;
  assert (select is_course from feedback_course_type_rules);
end $$;
set local request.jwt.claim.sub='fs_admin';
do $$ begin
  assert (select count(*) = 3 from feedback_score_summaries);
  assert exists(select from feedback_score_summaries where stats ? 'unmappedScoreTexts');
  assert exists(select from feedback_sync_times);
  assert exists(select from feedback_tasks);
  assert exists(select from feedback_responses);
end $$;
update feedback_score_results set teachers='[{"responses":2,"overall":1.5}]' where course_month='2026-12';
set local request.jwt.claim.sub='fs_teacher';
do $$ begin
  assert (select count(*) = 1 from feedback_score_summaries);
end $$;
set local request.jwt.claim.sub='fs_admin';
update feedback_score_results set status='final' where course_month='2026-12';
set local request.jwt.claim.sub='fs_teacher';
do $$ begin
  assert (select count(*) = 2 from feedback_score_summaries);
  assert (select teachers->0->>'responses' = '2' from feedback_score_summaries where course_month='2026-12');
  assert not exists(select from feedback_responses);
end $$;
set local request.jwt.claim.sub='fs_blocked';
do $$ begin
  assert not exists(select from feedback_score_summaries);
  assert not exists(select from feedback_tasks);
end $$;
rollback;
