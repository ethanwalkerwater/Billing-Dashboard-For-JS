-- 私有续跑状态不进入公开报告。版本只跟随生成输入、成品和人工编辑，通知、租约与模型标记不影响版本。
begin;
alter table public.classroom_lessons add column if not exists "reportRun" jsonb,
  add column if not exists "contentRevision" bigint not null default 0;
-- 仅首次升级承接旧流水线已经对老师开放的草稿，不把以后新建的未验结果放行。
do $$
begin
  if not exists (select from information_schema.columns where table_schema='public'
    and table_name='classroom_lessons' and column_name='summaryChecked') then
    alter table public.classroom_lessons add column "summaryChecked" boolean not null default false;
    update public.classroom_lessons set "summaryChecked"=true
      where kind in ('lesson','adhoc') and stage in ('summarizing','failed')
        and nullif(btrim(summary),'') is not null
        and (report->>'draft'='true' or notify is not null or "notifiedAt" is not null);
  end if;
end $$;
alter table public.classroom_manual_uploads add column if not exists "reportRun" jsonb;

create or replace function public.classroom_content_revision() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if (old.transcript,old."audioVersion",old."editedSummary",old."rawReport",old.report,old.summary,old."sourceVersions")
     is distinct from
     (new.transcript,new."audioVersion",new."editedSummary",new."rawReport",new.report,new.summary,new."sourceVersions") then
    new."contentRevision" := old."contentRevision" + 1;
  end if;
  if (old.transcript,old."audioVersion",old."sourceVersions") is distinct from
     (new.transcript,new."audioVersion",new."sourceVersions") then
    new."reportRun" := null;
    new."summaryChecked" := false;
  end if;
  return new;
end $$;
drop trigger if exists classroom_content_revision on public.classroom_lessons;
create trigger classroom_content_revision before update of transcript,"audioVersion","editedSummary","rawReport",report,summary,"sourceVersions"
  on public.classroom_lessons for each row execute function public.classroom_content_revision();
-- 手动任务被取消、清除转写或发布后不得保留临时内容。
create or replace function public.classroom_clear_report_run() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if new.status in ('published','cancelled') or new.transcript is distinct from old.transcript
     or (old.status='failed' and new.status<>'failed') then new."reportRun" := null; end if;
  return new;
end $$;
drop trigger if exists classroom_clear_report_run on public.classroom_manual_uploads;
create trigger classroom_clear_report_run before update of status,transcript on public.classroom_manual_uploads
  for each row execute function public.classroom_clear_report_run();
commit;

-- 逆迁移：先回退服务，确认无在途生成，再执行下列语句。必须先于手动上传逆迁移执行。
/*
begin;
drop trigger if exists classroom_clear_report_run on public.classroom_manual_uploads;
drop function if exists public.classroom_clear_report_run();
drop trigger if exists classroom_content_revision on public.classroom_lessons;
drop function if exists public.classroom_content_revision();
alter table public.classroom_lessons drop column "contentRevision", drop column "reportRun", drop column "summaryChecked";
alter table public.classroom_manual_uploads drop column "reportRun";
commit;
*/
