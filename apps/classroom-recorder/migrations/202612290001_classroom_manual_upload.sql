begin;
set local lock_timeout='5s';
alter table public.fupan_decisions add column if not exists lesson_generation integer not null default 1;
alter table public.fupan_notes add column if not exists lesson_generation integer not null default 1;
alter table public.classroom_content_reviews add column if not exists lesson_generation integer not null default 1;
alter table public.classroom_lessons
  add column if not exists generation integer not null default 1,
  add column if not exists "reusedReportToken" boolean not null default false,
  add column if not exists "studentIds" jsonb,
  add column if not exists "lastPublishIsReplace" boolean,
  add column if not exists "sourceVersions" jsonb,
  add column if not exists "audioVersion" integer not null default 0,
  add column if not exists "audioSource" text not null default 'app' check ("audioSource" in ('app','manual')),
  add column if not exists "audioFileName" text,
  add column if not exists "uploadedByOpenId" text,
  add column if not exists "uploadedByName" text,
  add column if not exists "activeManualUploadId" text,
  add column if not exists "audioExpiring" boolean not null default false,
  add column if not exists "sourceChangedAt" bigint,
  add column if not exists "removedAt" bigint,
  drop constraint if exists classroom_lessons_stage_check;
alter table public.classroom_lessons add constraint classroom_lessons_stage_check
  check(stage in ('recording','queued','transcribing','summarizing','done','failed','empty','removed'));

create table if not exists public.classroom_manual_uploads (
  "uploadId" text primary key check ("uploadId" ~ '^mu_[A-Za-z0-9_-]{22}$'),
  "lessonId" text not null check ("lessonId" ~ '^rec[A-Za-z0-9]+$'),
  "teacherOpenId" text not null, "actorOpenId" text not null, "actorName" text not null,
  "baseVersion" integer not null, "isReplace" boolean not null, "takeoverApp" boolean not null,
  "uploadMode" text not null check ("uploadMode" in ('put','tus','parts')),
  "objectKey" text unique not null check ("objectKey"="lessonId"||'/manual-'||"uploadId"||'.'||ext),
  "fileName" text not null, ext text not null check(ext in ('m4a','mp3','wav','aac','ogg','flac','amr','mp4','3gp')),
  "sizeBytes" bigint not null check ("sizeBytes" between 1 and 188743680),
  "head64Hash" text not null check ("head64Hash" ~ '^[0-9a-f]{64}$'),
  "clientDurationSec" integer, status text not null default 'signing'
    check(status in ('signing','uploaded','submitting','transcribing','summarizing','published','failed','cancelled')),
  "asrTaskId" bigint, "tencentSubmit" text check ("tencentSubmit" in ('started','ok','failed')),
  "audioSec" integer, transcript text, archive jsonb, summary text, report jsonb, lesson jsonb not null,
  attempts integer not null default 0, error text not null default '', "errorCode" text,
  "lockedUntil" bigint not null default 0, "leaseOwner" text, "checkedAt" bigint,
  "createdAt" bigint not null, "updatedAt" bigint not null, "expiresAt" bigint not null
);
alter table public.classroom_manual_uploads
  add column if not exists generation integer not null default 1,
  add column if not exists "studentIds" jsonb,
  add column if not exists "submitNonce" text,
  add column if not exists "assembledHash" text,
  add column if not exists "promptVersion" integer,
  add column if not exists "styleAt" bigint,
  add column if not exists "summaryModel" text;
create unique index if not exists classroom_manual_task_id on public.classroom_manual_uploads ("asrTaskId") where "asrTaskId" is not null;
create unique index if not exists classroom_manual_uploads_one_active on public.classroom_manual_uploads ("lessonId")
  where status in ('signing','uploaded','submitting','transcribing','summarizing');
create index if not exists classroom_upload_history on public.classroom_manual_uploads ("lessonId","createdAt" desc);

create table if not exists public.classroom_lesson_versions (
  "lessonId" text references public.classroom_lessons("_id"), slot text check(slot in ('original','previous')),
  version integer not null, "savedAt" bigint not null, "audioSource" text not null, "audioFileName" text,
  "mergedFileId" text, "audioSec" integer, stage text not null, "asrTaskId" bigint, diar jsonb,
  transcript text, "rawTranscript" text, summary text, "editedSummary" text, report jsonb, "rawReport" jsonb,
  archive jsonb, "promptVersion" integer, "styleAt" bigint, "gapMinutes" integer, finish jsonb,
  "audioDeletedAt" bigint, "audioExpiring" boolean not null, "uploadedByOpenId" text, "uploadedByName" text,
  "fupanSourceHash" text, "summaryModel" text, primary key ("lessonId",slot)
);
create table if not exists public.classroom_audio_garbage (
  id uuid primary key default gen_random_uuid(), "lessonId" text not null, "objectKey" text not null,
  reason text not null, "createdAt" bigint not null default (extract(epoch from now())*1000)::bigint, "deletedAt" bigint
);
alter table public.classroom_audio_garbage add column if not exists "deletingUntil" bigint not null default 0;
alter table public.classroom_audio_garbage add column if not exists "eligibleAt" bigint not null default 0;
create unique index if not exists classroom_garbage_live on public.classroom_audio_garbage ("objectKey") where "deletedAt" is null;
alter table public.classroom_manual_uploads enable row level security;
alter table public.classroom_lesson_versions enable row level security;
alter table public.classroom_audio_garbage enable row level security;
revoke all on public.classroom_manual_uploads,public.classroom_lesson_versions,public.classroom_audio_garbage from public,anon,authenticated;
grant select,insert,update,delete on public.classroom_manual_uploads,public.classroom_lesson_versions,public.classroom_audio_garbage to service_role;

create or replace view public.classroom_lesson_people as
  select distinct "teacherName",student,"teacherOpenId" from public.classroom_lessons where stage<>'removed';

create or replace function public.manual_student_ids(ids jsonb) returns jsonb
language sql immutable set search_path=pg_catalog,public as $$
  select coalesce(jsonb_agg(distinct btrim(id) order by btrim(id)), '[]')
  from jsonb_array_elements_text(case when jsonb_typeof(ids)='array' then ids else '[]' end) id
  where nullif(btrim(id),'') is not null
$$;

create or replace function public.manual_identity_matches(ids jsonb,student text,current_ids jsonb,current_name text)
returns boolean language sql immutable set search_path=pg_catalog,public as $$
  select manual_student_ids(ids)<>'[]' and manual_student_ids(ids)=manual_student_ids(current_ids)
$$;

create or replace function public.save_lesson_summary_guarded(p_lesson_id text,p_text text,p_expected_audio_version integer,
  p_expected_base text,p_require_base boolean) returns boolean language plpgsql set search_path=pg_catalog,public as $$
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  update classroom_lessons set "editedSummary"=p_text,"updatedAt"=(extract(epoch from clock_timestamp())*1000)::bigint
    where "_id"=p_lesson_id and stage<>'removed' and "audioVersion"=p_expected_audio_version
      and (p_require_base is false or encode(sha256(convert_to(coalesce("editedSummary",summary,''),'UTF8')),'hex')=p_expected_base);
  return found;
end $$;

-- 先按权限构造完整集合，再计算计数和分页。p_teacher 为空只供服务端核过身份的超管使用。
create or replace function public.admin_lessons_page(p_now bigint,p_teacher text,p_name text,p_query jsonb default '{}',
  p_id text default null,p_people boolean default false) returns jsonb
language sql stable set search_path=pg_catalog,public as $$
with months as (
  select 'm:'||to_char(m,'YYYY-MM') key from generate_series(
    date_trunc('month',to_timestamp((p_now-2592000000)/1000.0) at time zone 'Asia/Shanghai'),
    date_trunc('month',to_timestamp(p_now/1000.0) at time zone 'Asia/Shanghai'), interval '1 month') m
), cache as (
  select m.key,coalesce(c."syncedAt",0) synced from months m left join wb_cache c using(key)
), snapshots as (
  -- 课可能已移到窗口以外的月份。旧于窗口内全部快照的其他月份不可能覆盖它。
  select key,data,"syncedAt" synced from wb_cache
  where key like 'm:%' and "syncedAt">=(select min(synced) from cache where synced>0)
), latest as (
  select distinct on (x->>0) x,x->>0 id,key,
    case when x->>1 ~ '^[0-9]{13}$' then (x->>1)::bigint end starts,
    case when x->>2 ~ '^[0-9]{13}$' then (x->>2)::bigint end ends
  from snapshots cross join lateral jsonb_array_elements(case when jsonb_typeof(data->'rows')='array' then data->'rows' else '[]' end) x
  where (p_id is null or x->>0=p_id) and x->>0 ~ '^rec[A-Za-z0-9]+$'
  order by x->>0,synced desc,key desc
), schedule as (
  select *,case when jsonb_typeof(x->11)='array' and x->11<>'[]'::jsonb
    then array(select jsonb_array_elements_text(x->11)) else array(select btrim(n) from regexp_split_to_table(x->>6,'[、+]') n where btrim(n)<>'') end teachers
  from latest where key in (select key from months) and starts between p_now-2592000000 and p_now and ends is not null and coalesce(x->>9,'')=''
    and coalesce(x->>8,'') !~ '会议' and coalesce(x->>5,'') !~ '会议|咨询|到访|对接会|考试|模考|模测'
), roster as (
  select s->>'id' id,s->>'name' name from wb_cache cross join lateral
    jsonb_array_elements(case when jsonb_typeof(data->'rows')='array' then data->'rows' else '[]' end) s where key='roster'
), visible as (
  select l."_id",l.student,l.course,l.kind,l."teacherName",l."startAt",l."endAt",l."audioSec",l."audioDeletedAt",
    l.stage,l.attempts,l."promptVersion",l.archive->'stats' stats,l."audioSource",l."audioVersion",l."uploadedByName",
    coalesce(l."uploadedByOpenId"<>l."teacherOpenId",false) "uploadedByProxy",
    l."teacherOpenId" owner_id,array[l."teacherName"] teachers,l.archive is not null tryable,manual_student_ids(l."studentIds") "studentIds",l.generation "lessonGeneration"
  from classroom_lessons l where l.stage<>'removed' and (p_teacher is null or l."teacherOpenId"=p_teacher)
    and (p_id is null or l."_id"=p_id) and not p_people
  union all
  select s.id,coalesce(nullif(x->>4,''),r.name,''),coalesce(x->>5,''),'lesson',
    array_to_string(s.teachers,'、'),starts,ends,null,null,'unrecorded',0,null,null,null,0,null,false,null,s.teachers,false,manual_student_ids(x->3),coalesce(l.generation,1)
  from schedule s left join classroom_lessons l on l."_id"=s.id left join roster r on r.id=x#>>'{3,0}'
  where (l."_id" is null or l.stage='removed') and (p_teacher is null or p_name=any(s.teachers))
), items as (
  select v.*,case when matched then u.status end task,
    case when matched then jsonb_build_object('uploadId',u."uploadId",'status',u.status,'isReplace',u."isReplace",
      'uploadMode',u."uploadMode",'updatedAt',u."updatedAt") end "activeManualUpload",
    coalesce(u.status<>'failed' and matched is not true,false) "uploadConflict",
    (stage='recording' and "endAt"+1800000<p_now or stage='empty' and v."audioSec" is null and "audioDeletedAt" is null) waiting
  from visible v left join lateral (
    select u.*,u.generation=v."lessonGeneration" and
      (case when v.stage='unrecorded' then u.lesson->>'owner'=any(v.teachers) else u."teacherOpenId"=v.owner_id end)
      and manual_identity_matches(u."studentIds",u.lesson->>'student',v."studentIds",v.student) matched
    from classroom_manual_uploads u where u."lessonId"=v."_id" and u.status not in ('published','cancelled')
    order by u."createdAt" desc limit 1
  ) u on true
), flags as (
  select i.*,case when "uploadConflict" then false when task is not null then task in ('failed','signing')
    else kind='lesson' and (waiting or stage in ('empty','unrecorded') or stage='failed' and attempts>=3) end needs
  from items i
), page as (
  select f.*,exists(select from classroom_lesson_versions v join classroom_lessons l on l."_id"=v."lessonId"
    where v."lessonId"=f."_id" and v.slot='original' and
      (coalesce(l.transcript,''),coalesce(l."editedSummary",''),l.report,l."mergedFileId") is distinct from
      (coalesce(v.transcript,''),coalesce(v."editedSummary",''),v.report,v."mergedFileId")) replaced
  from flags f where p_id is not null or (
    (stage<>'unrecorded' or task is not null or "uploadConflict" or not (p_query?'tryable') and (p_query->>'kind' is null or p_query->>'kind'='lesson')
      and (p_query->>'stage' in ('needs-upload','unrecorded') or p_teacher is not null and p_query->>'stage' is null))
    and case coalesce(p_query->>'stage','')
      when '' then true when 'needs-upload' then needs when 'waiting' then waiting
      when 'processing' then stage in ('queued','transcribing','summarizing') or task in ('uploaded','submitting','transcribing','summarizing')
      when 'failed' then stage='failed' or task in ('failed','signing') else stage=p_query->>'stage' end
    and (p_query->>'kind' is null or kind=p_query->>'kind' or p_query->>'kind'='lesson' and kind='adhoc')
    and (not (p_query?'tryable') or tryable and kind in ('lesson','adhoc'))
    and (p_query->>'teacherOpenId' is null or owner_id=p_query->>'teacherOpenId'
      or owner_id is null and p_query->>'scheduleName'=any(teachers))
    and (p_query->>'teacher' is null or p_query->>'teacher'=any(teachers))
    and (p_query->>'student' is null or student=p_query->>'student')
    and (p_query->>'q' is null or concat_ws(' ',student,course,"teacherName") ilike '%'||(p_query->>'q')||'%')
    and (p_query->>'before' is null or ("startAt","_id")<((p_query->>'before')::bigint,coalesce(p_query->>'last',''))))
  order by "startAt" desc,"_id" desc limit 51
), first50 as (select * from page order by "startAt" desc,"_id" desc limit 50)
select case when p_people then coalesce((select jsonb_agg(jsonb_build_object('teacherName',n,'student',student,
    'teacherOpenId',coalesce(p_teacher,a."openId")) order by n,student)
  from (select distinct n,student from visible cross join lateral unnest(teachers) n where p_teacher is null or n=p_name) names
  left join (select distinct on ("scheduleName") "scheduleName","openId" from classroom_admin_sessions
    where "scheduleName" is not null order by "scheduleName","expiresAt" desc) a on a."scheduleName"=n),'[]')
else jsonb_build_object(
  'lessons',coalesce((select jsonb_agg(to_jsonb(f)-array['owner_id','teachers','tryable','task','waiting','needs'] order by "startAt" desc,"_id" desc) from first50 f),'[]'),
  'page',jsonb_build_object('syncedAt',(select min(synced) from cache),'stale',(select bool_or(synced<p_now-case
       when key='m:'||to_char(to_timestamp(p_now/1000.0) at time zone 'Asia/Shanghai','YYYY-MM') then 600000 else 86400000 end) from cache),
    'scheduleMissing',p_teacher is not null and nullif(p_name,'') is null,
    'counts',(select jsonb_build_object('needsUpload',count(*) filter(where needs),'unrecorded',count(*) filter(where stage='unrecorded')) from flags),
    'nextCursor',case when (select count(*) from page)>50 then
      (select rtrim(translate(encode(convert_to("startAt"||':'||"_id",'UTF8'),'base64'),'+/'||chr(10),'-_'),'=') from first50 order by "startAt","_id" limit 1) end))
end
$$;

create or replace function public.manual_busy(p_lesson_id text) returns boolean
language sql volatile set search_path=pg_catalog,public as $$
  select exists(select from classroom_manual_uploads where "lessonId"=p_lesson_id
    and status in ('signing','uploaded','submitting','transcribing','summarizing'))
$$;

-- 旧版块数要到 Storage 列目录才知道，先登记目录，清理时只展开其中的录音块。
create or replace function public.manual_retire_audio() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare eligible bigint:=(extract(epoch from clock_timestamp())*1000)::bigint + 22500000; -- 最长签名 6 小时 + 15 分钟
begin
  if old.stage='removed' and new.stage<>'removed' then
    if new."audioSource"='app' and (new.stage<>'recording' or new."teacherOpenId"<>old."teacherOpenId" or
        manual_identity_matches(old."studentIds",old.student,new."studentIds",new.student) is not true) then
      raise exception 'STUDENT_CHANGED';
    end if;
    if new."audioSource"='app' and exists(select from classroom_audio_garbage where "lessonId"=old."_id"
        and "deletedAt" is null and "deletingUntil">(extract(epoch from clock_timestamp())*1000)::bigint) then
      raise exception 'UPLOAD_BUSY';
    end if;
    new.generation:=old.generation+1;
  elsif new.stage<>'removed' and not (new."audioSource"='manual' and old."audioSource"='app') then
    return new;
  end if;
  insert into classroom_audio_garbage ("lessonId","objectKey",reason,"eligibleAt")
    select old."_id",key,case when new.stage='removed' then 'removed' else 'takeover' end,eligible
    from (
      select old."mergedFileId" key
      union select old.diar#>>'{timeline,object}'
      union select old."_id"||'/step-resume.gz' where old.diar->>'mode'='local'
      union select old."_id"||'/merged.mp3' where old."finalUploadAt" is not null or old.finish->'audio' is not null
      union select old."_id"||'/early.mp3' where old."earlyAt" is not null
      union select old."_id"||'/p-'||left(encode(sha256(convert_to(old."teacherOpenId"||'|'||
        coalesce(nullif(old.device,''),'-'),'UTF8')),'hex'),16)||'/' where old."partsAt" is not null or old.finish->'parts' is not null
      union select "fileId" from classroom_segments where "lessonId"=old."_id"
    ) files where key is not null
    on conflict ("objectKey") where "deletedAt" is null do update set "eligibleAt"=greatest(classroom_audio_garbage."eligibleAt",excluded."eligibleAt");
  if not exists(select from classroom_lesson_versions where "lessonId"=old."_id" and "audioSource"='app') then
    delete from classroom_segments where "lessonId"=old."_id";
    new."partsAt":=null; new."earlyAt":=null; new."finalUploadAt":=null;
  end if;
  return new;
end $$;
drop trigger if exists manual_retire_audio on public.classroom_lessons;
create trigger manual_retire_audio before update of stage on public.classroom_lessons
for each row when (old.kind='lesson') execute function public.manual_retire_audio();

-- 桌面端沿用条件 PATCH。更新时行已上锁，抢不到课程锁直接暂缓，避免与先锁课程的发布互等。
create or replace function public.manual_guard_desktop() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if new.kind<>'lesson' or (tg_op='UPDATE' and new."audioVersion"<>old."audioVersion") then return new; end if;
  if tg_op='INSERT' then
    perform pg_advisory_xact_lock(hashtext('lesson:'||new."_id"));
  elsif not pg_try_advisory_xact_lock(hashtext('lesson:'||new."_id")) then
    raise exception 'UPLOAD_BUSY';
  end if;
  if manual_busy(new."_id") and new."audioSource"='app' then raise exception 'UPLOAD_BUSY'; end if;
  return new;
end $$;
drop trigger if exists manual_guard_desktop on public.classroom_lessons;
create trigger manual_guard_desktop before insert or update of stage,finish,device,"partsAt","earlyAt","finalUploadAt"
on public.classroom_lessons for each row execute function public.manual_guard_desktop();

create or replace function public.manual_desktop_guard(p_lesson_id text,p_discard_owner text default null) returns text
language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into l from classroom_lessons where "_id"=p_lesson_id for update;
  if manual_busy(p_lesson_id) or l."activeManualUploadId" is not null then return 'UPLOAD_BUSY'; end if;
  if p_discard_owner is not null then
    if l."audioSource"='manual' or l.stage='removed' then return 'UPLOAD_BUSY'; end if;
    update classroom_lessons set stage='failed',attempts=3,error='老师在 App 里删除了这节课',
      "updatedAt"=(extract(epoch from now())*1000)::bigint
      where "_id"=p_lesson_id and "teacherOpenId"=p_discard_owner and stage<>'done';
  elsif l."audioSource"='manual' and l.stage='done' then return 'SHARED';
  end if;
  return null;
end $$;

create or replace function public.manual_queue_upload(u public.classroom_manual_uploads,p_reason text) returns void
language plpgsql set search_path=pg_catalog,public as $$
declare eligible bigint:=(extract(epoch from clock_timestamp())*1000)::bigint + 22500000;
begin
  insert into classroom_audio_garbage ("lessonId","objectKey",reason,"eligibleAt") values(u."lessonId",u."objectKey",p_reason,eligible) on conflict do nothing;
  if u."uploadMode"='parts' then
    insert into classroom_audio_garbage ("lessonId","objectKey",reason,"eligibleAt")
    select u."lessonId",u."lessonId"||'/tmp-'||u."uploadId"||'/'||lpad(n::text,3,'0'),p_reason,eligible
    from generate_series(1,ceil(u."sizeBytes"/8388608.0)::int) n on conflict do nothing;
  end if;
end $$;

-- 姓名不足以证明历史学生身份。已移除课另起代次，不沿用旧链接或版本。
create or replace function public.manual_student_matches(l public.classroom_lessons,u public.classroom_manual_uploads)
returns boolean language sql immutable set search_path=pg_catalog,public as $$
  select u.generation=coalesce(l.generation,1) and (l."_id" is null or l.stage='removed' or
    (l."teacherOpenId"=u."teacherOpenId" and manual_identity_matches(l."studentIds",l.student,u."studentIds",u.lesson->>'student')))
$$;

create or replace function public.create_manual_upload(p_lesson_id text,p_upload jsonb) returns jsonb
language plpgsql set search_path=pg_catalog,public as $$
declare u classroom_manual_uploads; l classroom_lessons; busy classroom_manual_uploads;
  t bigint:=(extract(epoch from now())*1000)::bigint; replace_old boolean;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into l from classroom_lessons where "_id"=p_lesson_id for update;
  select * into busy from classroom_manual_uploads where "lessonId"=p_lesson_id
    and status in ('signing','uploaded','submitting','transcribing','summarizing');
  u:=jsonb_populate_record(null::classroom_manual_uploads,p_upload);
  if u.generation is distinct from coalesce(l.generation,1) then return '{"error":"STALE"}'; end if;
  if busy."uploadId" is not null then
    if busy.generation<>u.generation or busy."teacherOpenId"<>u."teacherOpenId" or
       manual_identity_matches(busy."studentIds",busy.lesson->>'student',u."studentIds",u.lesson->>'student') is not true then
      return '{"error":"UPLOAD_BUSY"}';
    end if;
    return jsonb_build_object('error','UPLOAD_BUSY','upload',to_jsonb(busy)-array['transcript','archive','summary','report','submitNonce']);
  end if;
  if u."lessonId"<>p_lesson_id or u."baseVersion"<>coalesce(l."audioVersion",0)
    or (l.stage<>'removed' and l."teacherOpenId"<>u."teacherOpenId") then return '{"error":"STALE"}'; end if;
  if manual_student_matches(l,u) is not true then return '{"error":"STUDENT_CHANGED"}'; end if;
  if l."lockedUntil">t or l."audioExpiring" or l."activeManualUploadId" is not null then return '{"error":"UPLOAD_BUSY"}'; end if;
  if l.kind<>'lesson' or l.stage in ('queued','transcribing','summarizing') or (l.stage='failed' and nullif(l.summary,'') is not null)
    or (l.stage='recording' and l."endAt"+1800000>=t)
    or (u.lesson->>'startAt')::bigint not between t-2592000000 and t then return '{"error":"NOT_UPLOADABLE"}'; end if;
  replace_old:=coalesce(l.stage='done' or (l.stage='empty' and (l."audioSec" is not null or l."mergedFileId" is not null or l."audioDeletedAt" is not null)),false);
  if replace_old<>u."isReplace" then return '{"error":"STALE"}'; end if;
  if (l.stage='recording' or l.stage='empty' and not replace_old) and not u."takeoverApp" then return '{"error":"TAKEOVER_REQUIRED"}'; end if;
  update classroom_manual_uploads set status='cancelled',"updatedAt"=t where "lessonId"=p_lesson_id and status='failed';
  u.status:='signing'; u.attempts:=0; u.error:=''; u."lockedUntil":=0;
  insert into classroom_manual_uploads select u.*;
  update classroom_lessons set "activeManualUploadId"=u."uploadId" where "_id"=p_lesson_id;
  return '{"ok":true}';
end $$;

-- 领取、确认、失败与取消共用同一把锁。外部请求读到的 lease 过期后不能取消新的持有者。
create or replace function public.manual_transition(p_lesson_id text,p_upload_id text,p_owner text,p_action text,
  p_patch jsonb default '{}') returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare u classroom_manual_uploads; t bigint:=(extract(epoch from now())*1000)::bigint;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into u from classroom_manual_uploads where "uploadId"=p_upload_id and "lessonId"=p_lesson_id for update;
  if not found then return '{"error":"NOT_FOUND"}'; end if;
  if u.status='published' and p_action='cancelled' then return '{"error":"ALREADY_PUBLISHED"}'; end if;
  if u.status in ('published','cancelled') or u."leaseOwner" is distinct from p_owner then return '{"error":"STALE"}'; end if;
  if p_action='uploaded' then
    if exists(select from classroom_lessons where "_id"=p_lesson_id and
      ("activeManualUploadId" is distinct from p_upload_id or "audioVersion"<>u."baseVersion")) then return '{"error":"STALE"}'; end if;
    if u.status<>'signing' or u."expiresAt"<t or not manual_busy(p_lesson_id) then return '{"error":"STALE"}'; end if;
    if u."studentIds" is distinct from p_patch->'studentIds' or
       (coalesce(u."studentIds",'[]')='[]' and nullif(btrim(u.lesson->>'student'),'') is distinct from nullif(btrim(p_patch#>>'{lesson,student}'),'')) then
      return '{"error":"STUDENT_CHANGED"}';
    end if;
    u.lesson:=p_patch->'lesson';
    if exists(select from classroom_lessons l where "_id"=p_lesson_id and manual_student_matches(l,u) is not true) then
      return '{"error":"STUDENT_CHANGED"}';
    end if;
  elsif p_action in ('failed','cancelled') then
    perform manual_queue_upload(u,p_action);
    update classroom_lessons set "activeManualUploadId"=null where "_id"=p_lesson_id and "activeManualUploadId"=p_upload_id;
  else return '{"error":"STALE"}';
  end if;
  update classroom_manual_uploads set status=p_action,"updatedAt"=t,"lockedUntil"=0,"leaseOwner"=null,
    lesson=u.lesson,"errorCode"=p_patch->>'errorCode',error=coalesce(p_patch->>'error',''),
    attempts=case when p_action='failed' then 3 else attempts end
    where "uploadId"=p_upload_id and "leaseOwner" is not distinct from p_owner;
  return '{"ok":true}';
end $$;

-- 库内快照，保留人工改稿及首次识别指纹。撤回时先读走目标槽，再写 previous。
create or replace function public.manual_snapshot(l public.classroom_lessons,p_now bigint,p_first boolean,p_keep text default null)
returns void language plpgsql set search_path=pg_catalog,public as $$
declare old_key text; v classroom_lesson_versions;
begin
  v:=jsonb_populate_record(null::classroom_lesson_versions,to_jsonb(l));
  v."lessonId":=l."_id"; v.version:=l."audioVersion"; v."savedAt":=p_now;
  select source_hash into v."fupanSourceHash" from fupan_sources where lesson_id=l."_id";
  if p_first then
    v.slot:='original';
    insert into classroom_lesson_versions select v.* on conflict do nothing;
  end if;
  delete from classroom_lesson_versions where "lessonId"=l."_id" and slot='previous' returning "mergedFileId" into old_key;
  v.slot:='previous';
  insert into classroom_lesson_versions select v.*;
  if old_key is not null and old_key is distinct from p_keep and not exists (
    select from classroom_lesson_versions where "lessonId"=l."_id" and "mergedFileId"=old_key) then
    insert into classroom_audio_garbage ("lessonId","objectKey",reason,"eligibleAt") values(l."_id",old_key,'replaced',p_now+22500000) on conflict do nothing;
  end if;
end $$;

create or replace function public.publish_manual_upload(p_lesson_id text,p_upload_id text,p_owner text,p_token text,
  p_prompt integer,p_style bigint,p_model text) returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons; u classroom_manual_uploads; t bigint:=(extract(epoch from now())*1000)::bigint; v integer;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into u from classroom_manual_uploads where "uploadId"=p_upload_id and "lessonId"=p_lesson_id
    and "leaseOwner"=p_owner and status='summarizing' for update;
  if not found or u."leaseOwner" is null or u.transcript is null or u.archive is null or u.summary is null or u.report is null
    or u."audioSec" is null then return '{"error":"STALE"}'; end if;
  select * into l from classroom_lessons where "_id"=p_lesson_id for update;
  if coalesce(l."audioVersion",0)<>u."baseVersion" or (l."_id" is not null and l."activeManualUploadId" is distinct from p_upload_id)
    or l."audioExpiring" or l."lockedUntil">t then return '{"error":"STALE"}'; end if;
  if manual_student_matches(l,u) is not true then return '{"error":"STUDENT_CHANGED"}'; end if;
  if u."isReplace" then
    if l."_id" is null or l.stage not in ('done','empty') then return '{"error":"STALE"}'; end if;
    perform manual_snapshot(l,t,true);
  elsif l.stage='done' or (l.stage='empty' and (l."audioSec" is not null or l."mergedFileId" is not null or l."audioDeletedAt" is not null)) then
    return '{"error":"STALE"}';
  end if;
  insert into classroom_lessons as a ("_id","teacherOpenId","teacherName",student,course,location,"startAt","endAt","createdAt","updatedAt",
    stage,"reportToken","asrTaskId","mergedFileId","audioSec","audioSource","audioFileName","uploadedByOpenId","uploadedByName",
    transcript,archive,summary,report,"promptVersion","styleAt","gapMinutes","audioVersion","summaryModel",error,"studentIds","lastPublishIsReplace")
  values(p_lesson_id,u."teacherOpenId",u.lesson->>'teacherName',coalesce(u.lesson->>'student',''),u.lesson->>'course',coalesce(u.lesson->>'location',''),
    (u.lesson->>'startAt')::bigint,(u.lesson->>'endAt')::bigint,t,t,'done',case when l.stage='removed' then p_token else coalesce(nullif(btrim(l."reportToken"),''),p_token) end,u."asrTaskId",u."objectKey",u."audioSec",
    'manual',u."fileName",u."actorOpenId",u."actorName",u.transcript,u.archive,u.summary,u.report,p_prompt,p_style,0,1,p_model,'',u."studentIds",u."isReplace")
  on conflict ("_id") do update set
    "studentIds"=u."studentIds","lastPublishIsReplace"=u."isReplace",
    "reusedReportToken"=a.stage<>'removed' and nullif(btrim(a."reportToken"),'') is not null,
    "teacherOpenId"=excluded."teacherOpenId","teacherName"=excluded."teacherName",student=excluded.student,course=excluded.course,
    location=excluded.location,"startAt"=excluded."startAt","endAt"=excluded."endAt","updatedAt"=t,stage='done',"removedAt"=null,
    "reportToken"=excluded."reportToken","asrTaskId"=u."asrTaskId","mergedFileId"=u."objectKey","audioSec"=u."audioSec",
    "audioSource"='manual',"audioFileName"=u."fileName","uploadedByOpenId"=u."actorOpenId","uploadedByName"=u."actorName",
    transcript=u.transcript,"rawTranscript"=null,archive=u.archive,summary=u.summary,"editedSummary"=null,report=u.report,"rawReport"=null,
    "promptVersion"=p_prompt,"styleAt"=p_style,"summaryModel"=p_model,"gapMinutes"=0,finish=null,diar=null,error='',attempts=0,
    "failedStage"=null,"audioDeletedAt"=null,"audioExpiring"=false,"audioVersion"=a."audioVersion"+1,"activeManualUploadId"=null,
    notify=null,"notifiedAt"=null,copied=false returning "audioVersion" into v;
  update classroom_manual_uploads set status='published',"updatedAt"=t,transcript=null,archive=null,summary=null,report=null,
    "leaseOwner"=null,"lockedUntil"=0 where "uploadId"=p_upload_id and "leaseOwner"=p_owner;
  update classroom_lessons set "sourceChangedAt"=t where kind='merged' and sources ? p_lesson_id;
  return jsonb_build_object('ok',true,'audioVersion',v,'stage','done');
end $$;
-- PostgREST 传回的 JSON.stringify 文本不带 jsonb::text 的空格。先校验内容，再用原序列化计算指纹。
create or replace function public.manual_edit_matches(l public.classroom_lessons,p_hash text,p_report text) returns boolean
language sql immutable set search_path=pg_catalog,public as $$
  select coalesce(l.report,'null'::jsonb)=p_report::jsonb and p_hash=encode(sha256(convert_to(
    coalesce(l.transcript,'')||'|'||coalesce(l."editedSummary",'')||'|'||p_report,'UTF8')),'hex')
$$;

drop function if exists public.rollback_lesson_version(text,text,text,text);
create or replace function public.rollback_lesson_version(p_lesson_id text,p_slot text,p_expected_edit_hash text,p_report text,
  p_expected_audio_version integer default null,p_expected_target_version integer default null)
returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons; v classroom_lesson_versions; t bigint:=(extract(epoch from now())*1000)::bigint;
begin
  if p_expected_audio_version is null or p_expected_target_version is null then return '{"error":"BAD_BODY"}'; end if;
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into l from classroom_lessons where "_id"=p_lesson_id for update;
  if not found then return '{"error":"NOT_FOUND"}'; end if;
  if l."activeManualUploadId" is not null or manual_busy(p_lesson_id) then return '{"error":"UPLOAD_BUSY"}'; end if;
  if l."audioVersion"<>p_expected_audio_version
     or l."lockedUntil">t or manual_edit_matches(l,p_expected_edit_hash,p_report) is not true then return '{"error":"EDIT_CONFLICT"}'; end if;
  select * into v from classroom_lesson_versions where "lessonId"=p_lesson_id and slot=p_slot for update;
  if not found then return '{"error":"NO_VERSION"}'; end if;
  if v.version<>p_expected_target_version then return '{"error":"EDIT_CONFLICT"}'; end if;
  if (coalesce(l.transcript,''),coalesce(l."editedSummary",''),l.report,l."mergedFileId") is not distinct from
     (coalesce(v.transcript,''),coalesce(v."editedSummary",''),v.report,v."mergedFileId") then
    return jsonb_build_object('error',case when p_slot='original' then 'ALREADY_ORIGINAL' else 'NO_VERSION' end);
  end if;
  perform manual_snapshot(l,t,false,v."mergedFileId");
  perform set_config('classroom.restore_hash',coalesce(v."fupanSourceHash",''),true);
  update classroom_lessons set stage=v.stage,"asrTaskId"=v."asrTaskId",
    "mergedFileId"=case when v."audioDeletedAt" is null and not v."audioExpiring" then v."mergedFileId" end,
    "audioSec"=v."audioSec","audioSource"=v."audioSource","audioFileName"=v."audioFileName","uploadedByOpenId"=v."uploadedByOpenId",
    "uploadedByName"=v."uploadedByName",diar=v.diar,finish=v.finish,transcript=v.transcript,"rawTranscript"=v."rawTranscript",
    summary=v.summary,"editedSummary"=v."editedSummary",report=v.report,"rawReport"=v."rawReport",archive=v.archive,
    "promptVersion"=v."promptVersion","styleAt"=v."styleAt","gapMinutes"=v."gapMinutes","summaryModel"=v."summaryModel",
    "audioDeletedAt"=v."audioDeletedAt","audioExpiring"=v."audioExpiring","audioVersion"="audioVersion"+1,"updatedAt"=t,
    notify=null,"notifiedAt"=t,copied=false,attempts=0,error='' where "_id"=p_lesson_id;
  perform set_config('classroom.restore_hash','',true);
  update classroom_lessons set "sourceChangedAt"=t where kind='merged' and sources ? p_lesson_id;
  update classroom_manual_uploads set status='cancelled',"updatedAt"=t where "lessonId"=p_lesson_id and status='failed';
  return jsonb_build_object('ok',true,'audioVersion',l."audioVersion"+1,'stage',v.stage);
end $$;

drop function if exists public.remove_manual_upload(text,text,text);
create or replace function public.remove_manual_upload(p_lesson_id text,p_expected_edit_hash text,p_report text,
  p_expected_audio_version integer default null)
returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons; t bigint:=(extract(epoch from now())*1000)::bigint;
begin
  if p_expected_audio_version is null then return '{"error":"BAD_BODY"}'; end if;
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into l from classroom_lessons where "_id"=p_lesson_id for update;
  if not found then return '{"error":"NOT_FOUND"}'; end if;
  if l."activeManualUploadId" is not null or manual_busy(p_lesson_id) then return '{"error":"UPLOAD_BUSY"}'; end if;
  if l."audioVersion"<>p_expected_audio_version
     or l."lockedUntil">t or manual_edit_matches(l,p_expected_edit_hash,p_report) is not true then return '{"error":"EDIT_CONFLICT"}'; end if;
  if l."audioSource"<>'manual' or l.stage not in ('done','empty','failed') then
    return '{"error":"NOT_REMOVABLE","message":"只有首次手动上传的录音可以移除"}';
  elsif exists(select from classroom_lesson_versions where "lessonId"=p_lesson_id and slot='original') then
    return '{"error":"NOT_REMOVABLE","message":"这节课保留了原版录音，请用「撤回」"}';
  elsif exists(select from classroom_lessons where kind='merged' and sources ? p_lesson_id) then
    return '{"error":"NOT_REMOVABLE","message":"这节课已参与合并反馈，无法移除"}';
  end if;
  update classroom_manual_uploads set status='cancelled',"updatedAt"=t where "lessonId"=p_lesson_id and status='failed';
  update classroom_lessons set stage='removed',"removedAt"=t,"updatedAt"=t,"audioVersion"="audioVersion"+1,
    "audioSource"='app',"reusedReportToken"=false,"audioFileName"=null,"uploadedByName"=null,"uploadedByOpenId"=null,"audioExpiring"=false,
    "mergedFileId"=null,"audioDeletedAt"=null,report=null,"reportToken"=null,transcript=null,"rawTranscript"=null,
    "rawReport"=null,summary=null,"editedSummary"=null,archive=null,"audioSec"=null,"asrTaskId"=null,
    "promptVersion"=null,"styleAt"=null,"summaryModel"=null,notify=null,"notifiedAt"=null,diar=null,finish=null,
    "gapMinutes"=null,copied=false,error='',attempts=0 where "_id"=p_lesson_id;
  return jsonb_build_object('ok',true,'audioVersion',l."audioVersion"+1,'stage','unrecorded');
end $$;

-- fupan_previous_issues 和转办跟进共用此范围。按天缺录不属于单节课。
create or replace function public.fupan_decision_generation() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if new.finding_id<>'rule-missing' then
    select generation into strict new.lesson_generation from classroom_lessons
      where "_id"=new.lesson_id and stage<>'removed' for share;
  end if;
  return new;
end $$;
drop trigger if exists fupan_decision_generation on public.fupan_decisions;
create trigger fupan_decision_generation before insert on public.fupan_decisions
for each row execute function public.fupan_decision_generation();
revoke all on function public.fupan_decision_generation from public,anon,authenticated;

create or replace view public.fupan_scoped_decisions as
select d.* from public.fupan_decisions d
where (d.finding_id='rule-missing' and d.lesson_id ~ '^missing-[0-9]{4}-[0-9]{2}-[0-9]{2}$')
  or exists (select 1 from public.classroom_lessons l where l."_id"=d.lesson_id
    and l.stage<>'removed' and l.generation=d.lesson_generation
    and l."startAt">=1794326400000 and coalesce(l.kind,'lesson') in ('lesson','adhoc'));

create or replace view public.fupan_lesson_notes as
select n.lesson_id as "lessonId",n.request_id as "requestId",n.author_name as "by",n.created_at as at,
  n.tags,n.text,n.count_as_listened as "countAsListened"
from public.fupan_notes n join public.classroom_lessons l on l."_id"=n.lesson_id and n.lesson_generation=l.generation and l.stage<>'removed'
where coalesce(l.kind,'lesson') in ('lesson','adhoc')
  and l."startAt" >= extract(epoch from timestamptz '2026-11-11 00:00:00+08')*1000;

create or replace function public.fupan_add_note(p_lesson text,p_actor text,p_by text,p_request uuid,
  p_tags text[],p_text text,p_listened boolean) returns jsonb
language plpgsql set search_path = pg_catalog, public as $$
declare gen integer; saved public.fupan_notes%rowtype;
begin
  perform 1 from public.fupan_supervisors where open_id=p_actor for share;
  if not found then return '{"error":"forbidden"}'; end if;
  select generation into gen from public.classroom_lessons where "_id"=p_lesson and stage<>'removed' and coalesce(kind,'lesson') in ('lesson','adhoc')
    and "startAt" >= extract(epoch from timestamptz '2026-11-11 00:00:00+08')*1000 for share;
  if not found then return '{"error":"missing"}'; end if;
  insert into public.fupan_notes (lesson_id,author_id,author_name,request_id,tags,text,count_as_listened,lesson_generation)
    values (p_lesson,p_actor,p_by,p_request,p_tags,p_text,p_listened,gen) on conflict do nothing;
  if not found then
    select * into strict saved from public.fupan_notes where author_id=p_actor and request_id=p_request;
    if saved.lesson_generation<>gen or (saved.lesson_id,saved.tags,saved.text,saved.count_as_listened) is distinct from
       (p_lesson,p_tags,p_text,p_listened) then return '{"error":"stale"}'; end if;
  end if;
  return '{"ok":true}';
end;
$$;

create or replace view public.fupan_catalog_notes as
  select n.*,l."teacherOpenId" as "teacherId",l."startAt" from public.fupan_lesson_notes n
    join public.classroom_lessons l on l."_id"=n."lessonId";

create or replace view public.fupan_current_reviews as
select distinct on (r.lesson_id) r.* from public.classroom_content_reviews r
join public.fupan_sources s using (lesson_id,source_hash)
join public.classroom_lessons l on l."_id"=r.lesson_id
where r.lesson_generation=l.generation and l.stage<>'removed' and l."startAt">=1794326400000 and coalesce(l.kind,'lesson') in ('lesson','adhoc')
order by r.lesson_id,(r.status='done') desc,r.version desc;

-- 复盘：人工改字仍锁定原指纹，切换录音则重新激活对应版本的待办。
create or replace function public.classroom_review_sync_source() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare h text;
begin
  if coalesce(new.kind,'lesson') not in ('lesson','adhoc') or nullif(btrim(new.transcript),'') is null then
    delete from fupan_sources where lesson_id=new."_id";
  elsif tg_op='UPDATE' and old."audioVersion"=new."audioVersion" and exists(select from fupan_sources where lesson_id=new."_id") then
    return new;
  else
    -- 复盘决策的键还含来源指纹。重建后即使转写相同，旧代次的结论和租约也不能复用。
    h:=coalesce(nullif(current_setting('classroom.restore_hash',true),''),
      encode(sha256(convert_to((case when new.generation>1 then new.generation::text||':' else '' end)||
        coalesce(nullif(btrim(new."rawTranscript"),''),new.transcript),'UTF8')),'hex'));
    insert into fupan_sources(lesson_id,source_hash) values(new."_id",h)
      on conflict(lesson_id) do update set source_hash=excluded.source_hash;
  end if;
  update classroom_content_reviews set status='superseded',lease=null
    where lesson_id=new."_id" and source_hash is distinct from h and status in ('pending','running','failed');
  if h is not null and new."startAt">=1794326400000 then
    insert into classroom_content_reviews as r (lesson_id,source_hash,lesson_generation) values(new."_id",h,new.generation)
      on conflict(lesson_id,source_hash,version) do update set status='pending',lease=null,available_at=now(),attempts=0
      where r.status='superseded';
  end if;
  return new;
end $$;
drop trigger if exists classroom_review_sync_source on public.classroom_lessons;
create trigger classroom_review_sync_source after insert or update of transcript,"rawTranscript",kind,"audioVersion"
on public.classroom_lessons for each row execute function public.classroom_review_sync_source();

-- 复盘先锁课程，再按同一个来源领取任务。切换版本的触发器会清掉旧租约。
create or replace function public.claim_classroom_review(p_id text,p_version integer,p_lease uuid)
returns jsonb language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons; job classroom_content_reviews;
begin
  select * into l from classroom_lessons where "_id"=p_id and stage<>'removed' and kind in ('lesson','adhoc') for share;
  if not found then return null; end if;
  update classroom_content_reviews r set status='running',lease=p_lease,attempts=r.attempts+1,available_at=now()+interval '8 minutes'
  from fupan_sources s where s.lesson_id=p_id and r.lesson_id=p_id and r.source_hash=s.source_hash and r.version=p_version and r.lesson_generation=l.generation
    and r.status in ('pending','running','failed') and r.attempts<4 and r.available_at<=now()
  returning r.* into job;
  if not found then return null; end if;
  return jsonb_build_object('generation',l.generation,'kind',l.kind,'teacherName',l."teacherName",'student',l.student,
    'transcript',l.transcript,'rawTranscript',l."rawTranscript",'source_hash',job.source_hash,'attempts',job.attempts);
end $$;

-- 在登记来源和模型写回两个时点重验。重出时已持有合并行锁，遇发布中的源课立即退让，避免反向等锁。
create or replace function public.manual_guard_merge() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
declare id text; l classroom_lessons;
begin
  if new.kind<>'merged' or new.stage not in ('summarizing','done') then return new; end if;
  if new."sourceVersions" is null then raise exception 'SOURCES_CHANGED'; end if;
  for id in select jsonb_array_elements_text(new.sources) order by 1 loop
    if not pg_try_advisory_xact_lock(hashtext('lesson:'||id)) then raise exception 'SOURCES_CHANGED'; end if;
    -- 已取得课程锁，等待正在标已复制或写通知的短事务完成，再比较实际输入。
    select * into l from classroom_lessons where "_id"=id for share;
    if not found or l.stage<>'done' or l.kind not in ('lesson','adhoc')
      or (l.kind='lesson' and manual_student_ids(l."studentIds")='[]')
      or new."sourceVersions"->id is distinct from jsonb_build_array(
        l."audioVersion",l."teacherOpenId",l.student,l."studentIds",
        encode(sha256(convert_to(coalesce(l."editedSummary",l.summary,''),'UTF8')),'hex'),
        encode(sha256(convert_to(coalesce(l.transcript,''),'UTF8')),'hex'),l.kind)
      then raise exception 'SOURCES_CHANGED'; end if;
  end loop;
  if new.stage='done' then new."sourceChangedAt":=null; end if;
  return new;
end $$;
drop trigger if exists manual_guard_merge on public.classroom_lessons;
create trigger manual_guard_merge before insert or update of sources,stage on public.classroom_lessons
for each row execute function public.manual_guard_merge();

-- 同一腾讯任务只能接回一次。发布时主表与本课已收单的上传任务共享任务号。
create or replace function public.manual_guard_task() returns trigger
language plpgsql set search_path=pg_catalog,public as $$
begin
  if new."asrTaskId" is null then return new; end if;
  perform pg_advisory_xact_lock(hashtext('asr:'||new."asrTaskId"));
  if tg_table_name='classroom_manual_uploads' then
    if exists(select from classroom_lessons where "asrTaskId"=new."asrTaskId")
      or exists(select from classroom_lesson_versions where "asrTaskId"=new."asrTaskId") then raise exception 'BAD_TASK'; end if;
  elsif exists(select from classroom_manual_uploads where "asrTaskId"=new."asrTaskId" and "lessonId"<>new."_id") then
    raise exception 'BAD_TASK';
  end if;
  return new;
end $$;
drop trigger if exists manual_guard_task on public.classroom_manual_uploads;
create trigger manual_guard_task before insert or update of "asrTaskId" on public.classroom_manual_uploads
for each row execute function public.manual_guard_task();
drop trigger if exists manual_guard_task on public.classroom_lessons;
create trigger manual_guard_task before insert or update of "asrTaskId" on public.classroom_lessons
for each row execute function public.manual_guard_task();

-- 阶段 0 不依赖主表，过期后迟到的 commit 也不能重新激活。
create or replace function public.manual_expire_uploads(p_now bigint) returns void
language plpgsql set search_path=pg_catalog,public as $$
declare u classroom_manual_uploads;
begin
  for u in select * from classroom_manual_uploads where status='signing' and "expiresAt"<p_now
    and "lockedUntil"<p_now order by "lessonId" limit 20 loop
    perform pg_advisory_xact_lock(hashtext('lesson:'||u."lessonId"));
    if exists(select from classroom_manual_uploads where "uploadId"=u."uploadId" and status='signing'
      and "expiresAt"<p_now and "lockedUntil"<p_now for update) then
      perform manual_transition(u."lessonId",u."uploadId",u."leaseOwner",'cancelled',
        '{"errorCode":"EXPIRED","error":"上传超过有效期，已自动取消。请重新上传。"}');
    end if;
  end loop;
end $$;

create or replace function public.manual_mark_audio(p_lesson_id text,p_version integer,p_now bigint,p_files text[])
returns void language plpgsql set search_path=pg_catalog,public as $$
declare l classroom_lessons;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  select * into l from classroom_lessons where "_id"=p_lesson_id and "audioVersion"=p_version
    and "startAt"<p_now-2592000000 and "audioDeletedAt" is null and "lockedUntil"<p_now
    and stage not in ('recording','transcribing','queued','removed') for update;
  if not found or l."activeManualUploadId" is not null or manual_busy(p_lesson_id) then return; end if;
  update classroom_lessons set "audioExpiring"=true where "_id"=p_lesson_id;
  update classroom_lesson_versions set "audioExpiring"=true where "lessonId"=p_lesson_id and "audioDeletedAt" is null;
  insert into classroom_audio_garbage ("lessonId","objectKey",reason)
  select p_lesson_id,key,'expired' from (
    select unnest(p_files) key union select l."mergedFileId" union select l.diar#>>'{timeline,object}'
    union select "fileId" from classroom_segments where "lessonId"=p_lesson_id
    union select "mergedFileId" from classroom_lesson_versions where "lessonId"=p_lesson_id
    union select diar#>>'{timeline,object}' from classroom_lesson_versions where "lessonId"=p_lesson_id
  ) files where key is not null on conflict do nothing;
end $$;

create or replace function public.manual_garbage_batch() returns table("lessonId" text,"audioVersion" integer,files text[])
language sql stable set search_path=pg_catalog,public as $$
  with ids as (select "lessonId" id from classroom_audio_garbage where "deletedAt" is null
    and "eligibleAt"<=(extract(epoch from now())*1000)::bigint
    union select "_id" from classroom_lessons where "audioExpiring")
  select i.id,l."audioVersion",coalesce(array_agg(g."objectKey") filter(where g.id is not null),'{}')
  from ids i left join classroom_lessons l on l."_id"=i.id
  left join classroom_audio_garbage g on g."lessonId"=i.id and g."deletedAt" is null
    and g."eligibleAt"<=(extract(epoch from now())*1000)::bigint
  where not exists(select from classroom_manual_uploads u where u."objectKey"=g."objectKey" and u.status not in ('cancelled','failed','published'))
    and not exists(select from classroom_lessons a where a."_id"=g."lessonId" and not a."audioExpiring" and a.stage<>'removed'
      and (a."mergedFileId"=g."objectKey" or a.diar#>>'{timeline,object}'=g."objectKey"
        or (a."audioSource"='app' and g."objectKey" not like a."_id"||'/manual-%' and g."objectKey" not like a."_id"||'/tmp-%')))
    and not exists(select from classroom_lesson_versions v where v."lessonId"=g."lessonId" and not v."audioExpiring"
      and (v."mergedFileId"=g."objectKey" or v.diar#>>'{timeline,object}'=g."objectKey"
        or (v."audioSource"='app' and g."objectKey" not like v."lessonId"||'/manual-%' and g."objectKey" not like v."lessonId"||'/tmp-%')))
  group by i.id,l."audioVersion" order by min(g."createdAt") nulls first,i.id limit 20
$$;

-- 列目录可能很慢。删除前在重建使用的课程锁内重查全部引用，领取桌面路径的排他权。
create or replace function public.manual_claim_audio(p_lesson_id text,p_version integer,p_files text[])
returns boolean language plpgsql set search_path=pg_catalog,public as $$
declare t bigint;
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  perform 1 from classroom_lessons where "_id"=p_lesson_id for update;
  t:=(extract(epoch from clock_timestamp())*1000)::bigint;
  if not exists(select from manual_garbage_batch() b where b."lessonId"=p_lesson_id
      and b."audioVersion" is not distinct from p_version and b.files @> p_files)
    or exists(select from classroom_audio_garbage where "lessonId"=p_lesson_id
      and "deletedAt" is null and "deletingUntil">t) then return false; end if;
  update classroom_audio_garbage set "deletingUntil"=t+300000
    where "lessonId"=p_lesson_id and "objectKey"=any(p_files) and "deletedAt" is null;
  return found;
end $$;
revoke all on function public.manual_claim_audio from public,anon,authenticated;
grant execute on function public.manual_claim_audio to service_role;

create or replace function public.manual_finish_audio(p_lesson_id text,p_version integer,p_now bigint,p_files text[])
returns void language plpgsql set search_path=pg_catalog,public as $$
begin
  perform pg_advisory_xact_lock(hashtext('lesson:'||p_lesson_id));
  if exists(select from classroom_lessons where "_id"=p_lesson_id and "audioVersion" is distinct from p_version) then return; end if;
  update classroom_audio_garbage set "deletedAt"=p_now where "lessonId"=p_lesson_id and "objectKey"=any(p_files) and "eligibleAt"<=p_now and "deletedAt" is null;
  if exists(select from classroom_audio_garbage where "lessonId"=p_lesson_id and "deletedAt" is null) then return; end if;
  update classroom_lessons set "audioDeletedAt"=p_now,"mergedFileId"=null,"audioExpiring"=false
    where "_id"=p_lesson_id and "audioVersion"=p_version and "audioExpiring";
  update classroom_lesson_versions set "audioDeletedAt"=p_now,"mergedFileId"=null,"audioExpiring"=false
    where "lessonId"=p_lesson_id and "audioExpiring";
end $$;

create or replace function public.fupan_row_teachers(x jsonb)
returns text[] language sql immutable set search_path=pg_catalog,public as $$
  select coalesce(array_agg(distinct btrim(n)) filter (where btrim(n)<>''),'{}')
  from jsonb_array_elements_text(case when jsonb_typeof(x->11)='array' and x->11<>'[]'::jsonb then x->11
    else to_jsonb(regexp_split_to_array(coalesce(x->>6,''),'[、+]')) end) n
$$;
revoke all on function public.fupan_row_teachers(jsonb) from public,anon,authenticated;
grant execute on function public.fupan_row_teachers(jsonb) to service_role;

-- 已移除课程仅计入当前课表老师的分母，不再计入原归属老师的实录。
create or replace function public.fupan_teacher_coverage(p_teacher text,p_names text[],p_start bigint,p_now bigint)
returns table (recorded bigint,total bigint) language sql stable set search_path=pg_catalog,public as $$
  with months as (
    select 'm:'||to_char(m,'YYYY-MM') as key from generate_series(
      date_trunc('month',to_timestamp(p_start/1000.0) at time zone 'Asia/Shanghai'),
      date_trunc('month',to_timestamp(p_now/1000.0) at time zone 'Asia/Shanghai'), interval '1 month') m
  ), caches as (
    select c.data from months join public.wb_cache c using (key)
    where c."syncedAt">0 and c.data->>'h'<>'' and jsonb_typeof(c.data->'rows')='array'
  ), actual as (
    select "_id" as id,(coalesce("audioSec",0)>0 or nullif("mergedFileId",'') is not null
      or "asrTaskId" is not null or archive is not null) as recorded
    from public.classroom_lessons where stage<>'removed' and "teacherOpenId"=p_teacher
      and coalesce(kind,'lesson') in ('lesson','adhoc') and "startAt" between p_start and p_now
  ), expected as (
    select x->>0 as id from caches cross join lateral jsonb_array_elements(case when jsonb_typeof(data->'rows')='array' then data->'rows' else '[]' end) x
    cross join lateral (select public.fupan_row_teachers(x) as names) t
    left join public.classroom_lessons l on l."_id"=x->>0 and l.stage<>'removed'
    where case when x->>1 ~ '^[0-9]{13}$' then (x->>1)::bigint end between p_start and p_now and t.names && p_names
      and coalesce(x->>9,'')='' and coalesce(x->>8,'') !~ '会议'
      and coalesce(x->>5,'') !~ '会议|咨询|到访|对接会|考试|模考|模测'
      and (l."_id" is null or (l."teacherOpenId"=p_teacher and coalesce(l.kind,'lesson') in ('lesson','adhoc'))
        or (cardinality(t.names)>1 and coalesce(l.kind,'lesson')='lesson' and not (coalesce(l."audioSec",0)>0
          or nullif(l."mergedFileId",'') is not null or l."asrTaskId" is not null or l.archive is not null)))
    union select id from actual
  )
  select (select count(*) from actual where recorded),
    case when (select count(*) from months)=(select count(*) from caches) then (select count(*) from expected) end;
$$;
revoke all on function public.fupan_teacher_coverage(text,text[],bigint,bigint) from public,anon,authenticated;
grant execute on function public.fupan_teacher_coverage(text,text[],bigint,bigint) to service_role;

-- 与 202611220003 相同，改动：
-- 1. 合上的课按每位老师各展开一行，各自算连续缺录（认人只按这位老师的名字，单老师的课照旧先认录课老师）；
-- 2. 两位老师连续缺的是同一批课，合成一条，老师名用「、」连接（同一待办键只出现一次）；
-- 3. 按天汇总、已处理的旧待办里，一节课只算一次；有老师连续缺录的课只进连续缺录那条。
-- 单老师的课输出和原来完全一样（source_hash 不变，已处理的待办不会重开）
create or replace view public.fupan_missing_days as
with snapshot as (
  select distinct on (x->>0) x->>0 id, (x->>1)::bigint starts, (x->>2)::bigint ends, x, c."syncedAt" synced
  from public.wb_cache c cross join lateral jsonb_array_elements(case when c.key like 'm:%'
    and jsonb_typeof(c.data->'rows')='array' then c.data->'rows' else '[]' end) x
  where c.key between 'm:2026-11' and ('m:'||to_char(now() at time zone 'Asia/Shanghai','YYYY-MM'))
    and c.data->>'h'<>'' and x->>0 ~ '^rec[A-Za-z0-9]+$' and x->>1 ~ '^[0-9]{13}$' and x->>2 ~ '^[0-9]{13}$'
  order by x->>0,c."syncedAt" desc,c.key desc
), timetable as (
  select s.*,n.teacher,cardinality(n.names)>1 as shared
  from snapshot s cross join lateral (select public.fupan_row_teachers(s.x) as names) t
  cross join lateral (select t.names, unnest(case when cardinality(t.names)=0 then array[''] else t.names end) as teacher) n
), aliases as (
  select name,min(id) as id from public.fupan_catalog_identities identities cross join unnest(identities.aliases) name
  group by name having count(distinct id)=1
), courses as (
  select t.id,t.starts,case when t.shared then a.id else coalesce(nullif(l."teacherOpenId",''),a.id) end as teacher_id,t.teacher,
    l."_id" is null or (l.stage='empty' and l."audioDeletedAt" is null and coalesce(l."audioSec",0)=0
      and l."mergedFileId" is null and l.transcript is null and l.archive is null and l."asrTaskId" is null) as absent
  from timetable t left join public.classroom_lessons l on l."_id"=t.id and l.stage<>'removed' left join aliases a on a.name=t.teacher
  where t.starts>=1794326400000 and t.ends>t.starts and t.ends<=least(t.synced,(extract(epoch from now())*1000)::bigint-7200000)
    and coalesce(t.x->>9,'')='' and coalesce(t.x->>8,'') !~ '会议'
    and coalesce(t.x->>5,'') !~ '会议|咨询|到访|对接会|考试|模考|模测|^(空出|可排课|休息|请假|春节假期|课表确定|准备)$'
    and (jsonb_array_length(case when jsonb_typeof(t.x->3)='array' then t.x->3 else '[]' end)>0 or coalesce(t.x->>4,'')<>'')
  union all
  -- An actual unscheduled lesson between two missing schedules interrupts the run.
  select l."_id",l."startAt",l."teacherOpenId",l."teacherName",false from public.classroom_lessons l
    where l.stage<>'removed' and l."startAt" between 1794326400000 and (extract(epoch from now())*1000)::bigint and coalesce(l.kind,'lesson') in ('lesson','adhoc')
      and (l."audioDeletedAt" is not null or l."audioSec">0 or l.archive is not null or l.transcript is not null or l."mergedFileId" is not null)
      and not exists(select from snapshot t where t.id=l."_id")
), numbered as (
  select *,count(*) filter(where not absent) over(partition by teacher_id order by starts,id rows unbounded preceding) as run
  from courses
), missing as (
  select *,to_char(to_timestamp(starts/1000.0) at time zone 'Asia/Shanghai','YYYY-MM-DD') as day,
    teacher_id is not null and count(*) over(partition by teacher_id,run)>1 as repeated
  from numbered where absent
), handled as (
  select d.lesson_id,d.source_hash,d.snapshot,member->>'lessonId' as id
  from public.fupan_decisions d cross join lateral jsonb_array_elements(d.snapshot->'relatedLessons') member
  where d.finding_id='rule-missing'
), open_missing as (
  select * from missing m where not exists(select from handled h where h.id=m.id)
), streaks as (
  select max(m.day) as day_key,max(m.starts) as starts,count(*) as n,
    encode(sha256(convert_to(string_agg(m.id,',' order by m.id),'UTF8')),'hex') as source_hash,
    jsonb_agg(jsonb_build_object('lessonId',m.id,'startAt',m.starts) order by m.starts,m.id) as members,
    min(m.teacher) as who
  from open_missing m where m.repeated
  group by m.teacher_id,m.run
), lessons as (
  select distinct on (m.id) m.id,m.starts,m.day from open_missing m
  where not exists(select from open_missing r where r.id=m.id and r.repeated)
  order by m.id
), packets as (
  select day_key,starts,n,source_hash,members,'重要'::text as priority,string_agg(who,'、' order by who) as who
  from streaks group by day_key,starts,n,source_hash,members
  union all
  select max(m.day),max(m.starts),count(*),
    encode(sha256(convert_to(string_agg(m.id,',' order by m.id),'UTF8')),'hex'),
    jsonb_agg(jsonb_build_object('lessonId',m.id,'startAt',m.starts) order by m.starts,m.id),'一般',null
  from lessons m group by m.day
)
select 'missing-'||p.day_key as lesson_id,p.source_hash,p.day_key,p.starts,p.n,p.members,p.priority,p.who
from packets p
union all
select h.lesson_id,h.source_hash,substring(h.lesson_id from 9), min(m.starts), count(*),
  jsonb_agg(jsonb_build_object('lessonId',m.id,'startAt',m.starts) order by m.starts,m.id),
  h.snapshot->>'priority',h.snapshot->>'teacherName'
from handled h left join (select distinct on (id) id,starts from missing order by id) m using(id)
group by h.lesson_id,h.source_hash,h.snapshot
having count(m.id)=count(*);

create or replace view public.fupan_catalog_lessons as
  select l."_id" as id,l."teacherOpenId" as "teacherId",l."teacherName",l.student,l.course,l."startAt",l."endAt",l.stage,
    l."audioSec",l."audioDeletedAt" is not null as "audioDeleted",l."mergedFileId" is not null as "audioPresent",
    m.lesson_id is not null as "hasTranscript",m.metrics,r.status as "reviewStatus",
    summary.pending,summary.confirmed,summary."firstIssue",
    coalesce((select jsonb_agg(jsonb_build_object('start',x->'start','end',x->'end','kind',x->'kind') order by ord)
      from jsonb_array_elements(case when jsonb_typeof(l.archive->'segments')='array' then l.archive->'segments' else '[]' end)
        with ordinality as seg(x,ord)),'[]'::jsonb) as "miniSegments"
  from public.classroom_lessons l
  cross join lateral (
    select count(*) filter (where i.state='open')::int as pending, count(*) filter (where i.result='confirm')::int as confirmed,
      (jsonb_agg(jsonb_build_object('category',i.category,'priority',i.priority,'title',i.title,'state',i.state,
        'evidence',case when i.evidence->0 is not null then jsonb_build_array(i.evidence->0) else '[]'::jsonb end)
        order by case i.state when 'open' then 1 when 'follow' then 2 else 3 end,
          case i.priority when '紧急' then 1 when '重要' then 2 else 3 end,i."findingId")->0) as "firstIssue"
    from public.fupan_issues i where i."lessonId"=l."_id" and i."teacherOpenId"<>''
  ) summary
  left join public.fupan_lesson_metrics m on m.lesson_id=l."_id"
  left join public.fupan_current_reviews r on r.lesson_id=l."_id"
  where l.stage<>'removed' and l."startAt" >=1794326400000 and coalesce(l.kind,'lesson') in ('lesson','adhoc');

create or replace function public.fupan_teacher_stats(p_term bigint, p_month bigint, p_now bigint)
returns table (id text,name text,aliases text[], "monthIds" text[], courses text[], modes jsonb,
  "medianTalkRatio" numeric, pending bigint, confirmed bigint) language sql stable set search_path=pg_catalog,public as $$
  with term as materialized (
    select l."teacherOpenId" as "teacherId",m.metrics
      from public.classroom_lessons l join public.fupan_lesson_metrics m on m.lesson_id=l."_id"
      where l."startAt" between p_term and p_now and coalesce(l.kind,'lesson') in ('lesson','adhoc')
  ), people as (
    select "teacherOpenId" as id,(array_agg("teacherName" order by "startAt" desc))[1] as name,
      array_agg(distinct "teacherName") as names,
      array_agg(distinct "_id") filter(where "startAt">=p_month and (coalesce("audioSec",0)>0 or nullif("mergedFileId",'') is not null or "audioDeletedAt" is not null or stage='done')) as recorded,
      array_agg(distinct course) filter(where course<>'') as courses
    from public.classroom_lessons where stage<>'removed' and "startAt" between least(p_term,p_month) and p_now and coalesce(kind,'lesson') in ('lesson','adhoc')
    group by "teacherOpenId"
  ), totals as (
    select "teacherId",
      (percentile_cont(0.5) within group (order by (metrics->>'talkRatio')::numeric))::numeric as median
    from term group by "teacherId"
  ), issue_counts as (
    select "teacherOpenId" as id,count(*) filter (where state='open') as pending,
      count(*) filter (where result='confirm') as confirmed
    from public.fupan_issues where "teacherOpenId"<>'' and "startAt" between p_term and p_now group by "teacherOpenId"
  ), mode_counts as (
    select "teacherId",metrics->>'mode' mode,count(*) as n from term where metrics is not null group by 1,2
  ), session_names as (
    select "openId",array_agg(distinct "scheduleName") as names from classroom_sessions group by "openId"
  )
  select p.id,p.name,p.names||coalesce(s.names,'{}'::text[]),coalesce(p.recorded,'{}'::text[]),p.courses,
    coalesce((select jsonb_object_agg(m.mode,m.n) from mode_counts m where m."teacherId"=p.id),'{}'::jsonb),
    t.median,coalesce(i.pending,0),coalesce(i.confirmed,0)
  from people p left join totals t on t."teacherId"=p.id left join session_names s on s."openId"=p.id left join issue_counts i on i.id=p.id;
$$;
create or replace function public.fupan_week(p_from bigint, p_to bigint)
returns table (id text, "teacherId" text, "teacherName" text, course text, student text, "startAt" bigint,
  analyzed boolean, pending bigint, flagged boolean) language sql stable set search_path=pg_catalog,public as $$
  with issues as (
    select "lessonId",count(*) filter(where state in ('open','follow')) as pending
    from public.fupan_issues where "teacherOpenId"<>'' and "startAt">=p_from and "startAt"<p_to group by "lessonId"
  )
  select l."_id",l."teacherOpenId",l."teacherName",l.course,l.student,l."startAt",coalesce(r.status='done',false),
    coalesce(i.pending,0),i."lessonId" is not null
  from public.classroom_lessons l
  left join public.fupan_current_reviews r on r.lesson_id=l."_id"
  left join issues i on i."lessonId"=l."_id"
  where l.stage<>'removed' and l."startAt" >=greatest(p_from,1794326400000) and l."startAt"<p_to and coalesce(l.kind,'lesson') in ('lesson','adhoc')
  order by l."startAt",l."_id";
$$;
create or replace view public.fupan_rule_issues as
with recorded as not materialized (
  select l."_id",l."teacherOpenId",l."teacherName",l.course,l."startAt",l.stage,l.attempts,l.transcript,
    l."mergedFileId",l."gapMinutes",l."asrTaskId",l."audioSec",l.finish,l."audioSource" from public.classroom_lessons l
  where l."startAt">=1794326400000 and coalesce(l.kind,'lesson') in ('lesson','adhoc')
    and l."startAt">(extract(epoch from now())*1000)::bigint-2592000000 and l."audioDeletedAt" is null
    and not l."audioExpiring" and (l."mergedFileId" in (l."_id"||'/merged.mp3',l."_id"||'/early.mp3')
      or (split_part(l."mergedFileId",'/',1)=l."_id" and l."mergedFileId" ~ '^rec[A-Za-z0-9]+/manual-mu_[A-Za-z0-9_-]{22}[.](m4a|mp3|wav|aac|ogg|flac|amr|mp4|3gp)$'))
    and l."audioSec">=300 and l."asrTaskId">0
), complete_audio as (
  -- Only the complete MP3 manifest records a second byte count. Older segment-only estimates
  -- and early uploads cannot prove a seek is outside the track.
  select l."_id", l."audioSec", case when l.finish->>'startedAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
      and l.finish->>'endedAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
      and pg_input_is_valid(l.finish->>'startedAt','timestamptz') and pg_input_is_valid(l.finish->>'endedAt','timestamptz')
    then extract(epoch from ((l.finish->>'endedAt')::timestamptz - (l.finish->>'startedAt')::timestamptz)) end as wall
  from recorded l where l."audioSource"='app' and l.stage='done' and l."mergedFileId"=l."_id"||'/merged.mp3' and l."gapMinutes"=0
    and coalesce(l.finish->'pauses','[]'::jsonb)='[]'::jsonb
    and l.finish#>>'{audio,sha256}' ~ '^[0-9a-f]{64}$'
    and round(case when jsonb_typeof(l.finish#>'{audio,bytes}')='number'
      then (l.finish#>>'{audio,bytes}')::numeric end/4000)=l."audioSec"
), bad_offsets as (
  select r.lesson_id,r.source_hash,earliest.offset_sec, l."audioSec"
  from complete_audio l join public.fupan_current_reviews r on r.lesson_id=l."_id"
  cross join lateral (
    select min((e->>'start')::numeric) as offset_sec
    from jsonb_array_elements(r.findings) f cross join lateral jsonb_array_elements(f->'evidence') e
    where case when jsonb_typeof(e->'start')='number' then (e->>'start')::numeric end
      >greatest(l."audioSec",l.wall)+greatest(120,0.02*l."audioSec")
  ) earliest
  where r.version=2 and r.status='done' and abs(l.wall-l."audioSec")<=60 and earliest.offset_sec is not null
), candidates as (
  select t.lesson_id,t.source_hash,t.finding_id,l."teacherOpenId",l."teacherName",l.course,l."startAt",
    '课堂时间使用'::text as category,'一般'::text as priority,t.title,t.rationale,t.evidence
  from public.fupan_timing_rules t join public.classroom_lessons l on l."_id"=t.lesson_id
  union all
  select lesson_id,source_hash,'rule-missing','',coalesce(who,''),'课表与录音',starts,'录音与转写',priority,
    case when priority='重要' then '连续课程缺录，涉及 '||n||' 节待排查课程'
      else day_key||' 有 '||n||' 节已排课程未找到录音' end,
    case when priority='重要' then '同一老师相邻的已结束课程连续缺录。'
      else '按天汇总单节异常。' end||'请核对列出的课程、设备和上传情况。','[]'::jsonb from public.fupan_missing_days
  union all
  select l."_id",encode(sha256(convert_to(jsonb_build_array('rule-transcript-missing',l."_id",l."mergedFileId",l."asrTaskId")::text,'UTF8')),'hex'),
    'rule-transcript-missing',l."teacherOpenId",l."teacherName",l.course,l."startAt",'录音与转写','一般','课程已有录音，未找到转写',
    '录音已提交转写，处理已结束。请检查转写任务并视情况补转。','[]'::jsonb
  from recorded l where (l.stage='done' or (l.stage='failed' and l.attempts>=3))
    and (l.transcript is null or octet_length(l.transcript)=0)
  union all
  select l."_id",encode(sha256(convert_to(jsonb_build_array('rule-audio-offset',b.source_hash,b.offset_sec,b."audioSec")::text,'UTF8')),'hex'),
    'rule-audio-offset',l."teacherOpenId",l."teacherName",l.course,l."startAt",'录音与转写','重要','复核片段的时间超出原音',
    '最早超出范围的片段从第 '||floor(b.offset_sec)::text||' 秒开始，整段原音约 '||b."audioSec"||' 秒。请核对转写时间轴。','[]'::jsonb
  from bad_offsets b join public.classroom_lessons l on l."_id"=b.lesson_id
)
select c.lesson_id as "lessonId",c.source_hash as "sourceHash",1 as version,c.finding_id as "findingId",
  c."teacherOpenId",c."teacherName",c.course,c."startAt",coalesce(d.snapshot->>'category',c.category) as category,
  coalesce(d.snapshot->>'priority',c.priority) as priority,coalesce(d.snapshot->>'title',c.title) as title,
  coalesce(d.snapshot->>'check',c.rationale) as "check",c.evidence,coalesce(d.state,'open') as state,d.result,
  coalesce(d.owner,'') as owner,coalesce(d.note,'') as note,coalesce(d.history,'[]'::jsonb) as history
from candidates c left join public.fupan_scoped_decisions d
  on (d.lesson_id,d.source_hash,d.version,d.finding_id)=(c.lesson_id,c.source_hash,1,c.finding_id)
where d.lesson_id is not null or c.category='录音与转写' or not exists (
  select from public.fupan_ai_issues a where a."lessonId"=c.lesson_id and a.version>=2
    and a.category='课堂时间使用' and public.fupan_overlaps_clock(c.evidence,a.evidence)
);
revoke all on function public.manual_retire_audio from public,anon,authenticated;
grant execute on function public.manual_retire_audio to service_role;
revoke all on function public.manual_identity_matches from public,anon,authenticated;
grant execute on function public.manual_identity_matches to service_role;
revoke all on function public.manual_student_ids from public,anon,authenticated;
grant execute on function public.manual_student_ids to service_role;
revoke all on function public.save_lesson_summary_guarded from public,anon,authenticated;
grant execute on function public.save_lesson_summary_guarded to service_role;
revoke all on function public.manual_student_matches from public,anon,authenticated;
grant execute on function public.manual_student_matches to service_role;
revoke all on function public.manual_guard_merge from public,anon,authenticated;
grant execute on function public.manual_guard_merge to service_role;
revoke all on function public.manual_guard_task from public,anon,authenticated;
grant execute on function public.manual_guard_task to service_role;
revoke all on function public.claim_classroom_review from public,anon,authenticated;
grant execute on function public.claim_classroom_review to service_role;
revoke all on function public.admin_lessons_page from public,anon,authenticated;
grant execute on function public.admin_lessons_page to service_role;
revoke all on function public.manual_busy from public,anon,authenticated;
grant execute on function public.manual_busy to service_role;
revoke all on function public.manual_guard_desktop from public,anon,authenticated;
grant execute on function public.manual_guard_desktop to service_role;
revoke all on function public.manual_desktop_guard from public,anon,authenticated;
grant execute on function public.manual_desktop_guard to service_role;
revoke all on function public.manual_queue_upload from public,anon,authenticated;
grant execute on function public.manual_queue_upload to service_role;
revoke all on function public.create_manual_upload from public,anon,authenticated;
grant execute on function public.create_manual_upload to service_role;
revoke all on function public.manual_transition from public,anon,authenticated;
grant execute on function public.manual_transition to service_role;
revoke all on function public.manual_snapshot from public,anon,authenticated;
grant execute on function public.manual_snapshot to service_role;
revoke all on function public.publish_manual_upload from public,anon,authenticated;
grant execute on function public.publish_manual_upload to service_role;
revoke all on function public.manual_edit_matches from public,anon,authenticated;
grant execute on function public.manual_edit_matches to service_role;
revoke all on function public.rollback_lesson_version from public,anon,authenticated;
grant execute on function public.rollback_lesson_version to service_role;
revoke all on function public.remove_manual_upload from public,anon,authenticated;
grant execute on function public.remove_manual_upload to service_role;
revoke all on function public.classroom_review_sync_source from public,anon,authenticated;
grant execute on function public.classroom_review_sync_source to service_role;
revoke all on function public.manual_expire_uploads from public,anon,authenticated;
grant execute on function public.manual_expire_uploads to service_role;
revoke all on function public.manual_mark_audio from public,anon,authenticated;
grant execute on function public.manual_mark_audio to service_role;
revoke all on function public.manual_garbage_batch from public,anon,authenticated;
grant execute on function public.manual_garbage_batch to service_role;
revoke all on function public.manual_finish_audio from public,anon,authenticated;
grant execute on function public.manual_finish_audio to service_role;
notify pgrst,'reload schema';
commit;

-- 逆迁移前先停写（含定时器、回调、桌面上传），等待在途任务结束。
-- 备份 classroom_lessons、classroom_manual_uploads、classroom_lesson_versions、classroom_audio_garbage 四表，
-- 另保存主行、分段、复盘来源和对象引用清单及桶内原件，校验可恢复。
-- 优先保留扩展表和兼容读取。必须降级时，先恢复旧版可读的原版主行，核对回听、家长链接、复盘和清理，
-- 归档并处理完历史槽及待删对象再执行。保留代次和笔记隔离，避免回滚后历史笔记重新串课。
/*
begin;
lock table public.classroom_lessons,public.classroom_manual_uploads,public.classroom_lesson_versions,public.classroom_audio_garbage in access exclusive mode;
do $$
begin
  if exists(select from public.classroom_lessons where "audioSource"='manual' or "mergedFileId" like '%/manual-%' or "activeManualUploadId" is not null)
    or exists(select from public.classroom_lesson_versions)
    or exists(select from public.classroom_manual_uploads where status not in ('published','cancelled'))
    or exists(select from public.classroom_audio_garbage where "deletedAt" is null) then
    raise exception 'MANUAL_AUDIO_RESTORE_REQUIRED';
  end if;
end $$;
drop trigger if exists manual_retire_audio on public.classroom_lessons;
drop trigger if exists manual_guard_desktop on public.classroom_lessons;
drop trigger if exists classroom_review_sync_source on public.classroom_lessons;
create or replace view public.fupan_rule_issues as
with recorded as not materialized (
  select l."_id",l."teacherOpenId",l."teacherName",l.course,l."startAt",l.stage,l.attempts,l.transcript,
    l."mergedFileId",l."gapMinutes",l."asrTaskId",l."audioSec",l.finish from public.classroom_lessons l
  where l."startAt">=1794326400000 and coalesce(l.kind,'lesson') in ('lesson','adhoc')
    and l."startAt">(extract(epoch from now())*1000)::bigint-2592000000 and l."audioDeletedAt" is null
    and l."mergedFileId" in (l."_id"||'/merged.mp3',l."_id"||'/early.mp3')
    and l."audioSec">=300 and l."asrTaskId">0
), complete_audio as (
  -- Only the complete MP3 manifest records a second byte count. Older segment-only estimates
  -- and early uploads cannot prove a seek is outside the track.
  select l."_id", l."audioSec", case when l.finish->>'startedAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
      and l.finish->>'endedAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
      and pg_input_is_valid(l.finish->>'startedAt','timestamptz') and pg_input_is_valid(l.finish->>'endedAt','timestamptz')
    then extract(epoch from ((l.finish->>'endedAt')::timestamptz - (l.finish->>'startedAt')::timestamptz)) end as wall
  from recorded l where l.stage='done' and l."mergedFileId"=l."_id"||'/merged.mp3' and l."gapMinutes"=0
    and coalesce(l.finish->'pauses','[]'::jsonb)='[]'::jsonb
    and l.finish#>>'{audio,sha256}' ~ '^[0-9a-f]{64}$'
    and round(case when jsonb_typeof(l.finish#>'{audio,bytes}')='number'
      then (l.finish#>>'{audio,bytes}')::numeric end/4000)=l."audioSec"
), bad_offsets as (
  select r.lesson_id,r.source_hash,earliest.offset_sec, l."audioSec"
  from complete_audio l join public.fupan_current_reviews r on r.lesson_id=l."_id"
  cross join lateral (
    select min((e->>'start')::numeric) as offset_sec
    from jsonb_array_elements(r.findings) f cross join lateral jsonb_array_elements(f->'evidence') e
    where case when jsonb_typeof(e->'start')='number' then (e->>'start')::numeric end
      >greatest(l."audioSec",l.wall)+greatest(120,0.02*l."audioSec")
  ) earliest
  where r.version=2 and r.status='done' and abs(l.wall-l."audioSec")<=60 and earliest.offset_sec is not null
), candidates as (
  select t.lesson_id,t.source_hash,t.finding_id,l."teacherOpenId",l."teacherName",l.course,l."startAt",
    '课堂时间使用'::text as category,'一般'::text as priority,t.title,t.rationale,t.evidence
  from public.fupan_timing_rules t join public.classroom_lessons l on l."_id"=t.lesson_id
  union all
  select lesson_id,source_hash,'rule-missing','',coalesce(who,''),'课表与录音',starts,'录音与转写',priority,
    case when priority='重要' then '连续课程缺录，涉及 '||n||' 节待排查课程'
      else day_key||' 有 '||n||' 节已排课程未找到录音' end,
    case when priority='重要' then '同一老师相邻的已结束课程连续缺录。'
      else '按天汇总单节异常。' end||'请核对列出的课程、设备和上传情况。','[]'::jsonb from public.fupan_missing_days
  union all
  select l."_id",encode(sha256(convert_to(jsonb_build_array('rule-transcript-missing',l."_id",l."mergedFileId",l."asrTaskId")::text,'UTF8')),'hex'),
    'rule-transcript-missing',l."teacherOpenId",l."teacherName",l.course,l."startAt",'录音与转写','一般','课程已有录音，未找到转写',
    '录音已提交转写，处理已结束。请检查转写任务并视情况补转。','[]'::jsonb
  from recorded l where (l.stage='done' or (l.stage='failed' and l.attempts>=3))
    and (l.transcript is null or octet_length(l.transcript)=0)
  union all
  select l."_id",encode(sha256(convert_to(jsonb_build_array('rule-audio-offset',b.source_hash,b.offset_sec,b."audioSec")::text,'UTF8')),'hex'),
    'rule-audio-offset',l."teacherOpenId",l."teacherName",l.course,l."startAt",'录音与转写','重要','复核片段的时间超出原音',
    '最早超出范围的片段从第 '||floor(b.offset_sec)::text||' 秒开始，整段原音约 '||b."audioSec"||' 秒。请核对转写时间轴。','[]'::jsonb
  from bad_offsets b join public.classroom_lessons l on l."_id"=b.lesson_id
)
select c.lesson_id as "lessonId",c.source_hash as "sourceHash",1 as version,c.finding_id as "findingId",
  c."teacherOpenId",c."teacherName",c.course,c."startAt",coalesce(d.snapshot->>'category',c.category) as category,
  coalesce(d.snapshot->>'priority',c.priority) as priority,coalesce(d.snapshot->>'title',c.title) as title,
  coalesce(d.snapshot->>'check',c.rationale) as "check",c.evidence,coalesce(d.state,'open') as state,d.result,
  coalesce(d.owner,'') as owner,coalesce(d.note,'') as note,coalesce(d.history,'[]'::jsonb) as history
from candidates c left join public.fupan_decisions d
  on (d.lesson_id,d.source_hash,d.version,d.finding_id)=(c.lesson_id,c.source_hash,1,c.finding_id)
where d.lesson_id is not null or c.category='录音与转写' or not exists (
  select from public.fupan_ai_issues a where a."lessonId"=c.lesson_id and a.version>=2
    and a.category='课堂时间使用' and public.fupan_overlaps_clock(c.evidence,a.evidence)
);
create or replace function public.classroom_review_sync_source() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare
  h text;
begin
  if tg_op = 'UPDATE' then
    if old.kind is not distinct from new.kind
       and old.transcript is not distinct from new.transcript
       and old."rawTranscript" is not distinct from new."rawTranscript" then
      return new;
    end if;
  end if;

  -- 分支 1：非课程（会议/合并）或转写被清空 → 清理来源指纹并作废未完成复盘
  if coalesce(new.kind, 'lesson') not in ('lesson', 'adhoc')
     or nullif(btrim(new.transcript), '') is null then
    delete from public.fupan_sources where lesson_id = new."_id";
    update public.classroom_content_reviews
       set status = 'superseded', lease = null
     where lesson_id = new."_id"
       and status in ('pending', 'running', 'failed');
    return new;
  end if;

  -- 分支 2：已有来源指纹 → 锁定不变、不重入队、不作废在途任务（老师后续改转写不会丢风险点，也不会回退历史课）
  if exists (select 1 from public.fupan_sources where lesson_id = new."_id") then
    return new;
  end if;

  -- 分支 3：首次出现有效转写 → 以原识别文本算指纹，写 fupan_sources 并入队复盘
  h := encode(sha256(convert_to((case when new.generation>1 then new.generation::text||':' else '' end)||
    coalesce(nullif(btrim(new."rawTranscript"), ''), new.transcript), 'UTF8')), 'hex');
  insert into public.fupan_sources (lesson_id, source_hash)
  values (new."_id", h)
  on conflict (lesson_id) do nothing;

  if new."startAt" >= 1794326400000 then
    insert into public.classroom_content_reviews as r (lesson_id, source_hash, lesson_generation)
    values (new."_id", h, new.generation)
    on conflict (lesson_id, source_hash, version) do update
      set status = 'pending', attempts = 0, lease = null, available_at = now()
      where r.status = 'superseded';
  end if;

  return new;
end;
$$;

revoke all on function public.classroom_review_sync_source() from public, anon, authenticated;

create trigger classroom_review_sync_source
  after insert or update of transcript, "rawTranscript", kind on public.classroom_lessons
  for each row execute function public.classroom_review_sync_source();
drop trigger if exists manual_guard_merge on public.classroom_lessons;
drop trigger if exists manual_guard_task on public.classroom_lessons;
drop trigger if exists manual_guard_task on public.classroom_manual_uploads;
drop function if exists public.manual_student_matches;
drop function if exists public.manual_retire_audio;
drop function if exists public.manual_identity_matches;
drop function if exists public.manual_student_ids;
drop function if exists public.save_lesson_summary_guarded;

drop function if exists public.manual_guard_merge;
drop function if exists public.manual_guard_task;
drop function if exists public.claim_classroom_review;
drop function if exists public.manual_finish_audio;
drop function if exists public.manual_claim_audio;
drop function if exists public.manual_garbage_batch;
drop function if exists public.manual_mark_audio;
drop function if exists public.manual_expire_uploads;
drop function if exists public.remove_manual_upload;
drop function if exists public.rollback_lesson_version;
drop function if exists public.manual_edit_matches;
drop function if exists public.publish_manual_upload;
drop function if exists public.manual_snapshot;
drop function if exists public.manual_transition;
drop function if exists public.create_manual_upload;
drop function if exists public.manual_queue_upload;
drop function if exists public.manual_desktop_guard;
drop function if exists public.manual_guard_desktop;
drop function if exists public.manual_busy;
drop function if exists public.admin_lessons_page;
drop table public.classroom_audio_garbage,public.classroom_lesson_versions,public.classroom_manual_uploads;
update public.classroom_lessons set stage='empty' where stage='removed';
alter table public.classroom_lessons drop constraint classroom_lessons_stage_check,
  add constraint classroom_lessons_stage_check check(stage in ('recording','queued','transcribing','summarizing','done','failed','empty')),
  drop column "reusedReportToken",drop column "studentIds",drop column "lastPublishIsReplace",drop column "sourceVersions",
  drop column "audioVersion",drop column "audioSource",drop column "audioFileName",drop column "uploadedByOpenId",
  drop column "uploadedByName",drop column "activeManualUploadId",drop column "audioExpiring",drop column "sourceChangedAt",drop column "removedAt";
notify pgrst,'reload schema';
commit;
*/
