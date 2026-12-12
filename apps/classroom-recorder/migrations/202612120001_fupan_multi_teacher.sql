-- 课表「老师」改多选（2026-12）：合上的课谁都没录时，课表上每位老师都算漏录，每位老师的录课覆盖率分母都算这节。
-- 只替换课堂复盘的两个对象（fupan_teacher_coverage、fupan_missing_days），新增一个读快照老师的函数；不改表、不动数据。可重复执行。
begin;

-- 快照一行的全部老师：第 12 项（合上的课才有）优先；旧快照没有它，退回第 7 项（同步上线前多选被拼成「张+李」）。
-- 和 src/server/workbench.ts 的 teachersOf 同一口径
create or replace function public.fupan_row_teachers(x jsonb)
returns text[] language sql immutable set search_path=pg_catalog,public as $$
  select coalesce(array_agg(distinct btrim(n)) filter (where btrim(n)<>''),'{}')
  from jsonb_array_elements_text(case when jsonb_typeof(x->11)='array' and jsonb_array_length(x->11)>0 then x->11
    else to_jsonb(regexp_split_to_array(coalesce(x->>6,''),'[、+]')) end) n
$$;
revoke all on function public.fupan_row_teachers(jsonb) from public,anon,authenticated;
grant execute on function public.fupan_row_teachers(jsonb) to service_role;

-- 与 202611200007 相同，只改两处：按全部老师认课；合上的课对方建了档但没录到，也算进这位老师的分母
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
    from public.classroom_lessons where "teacherOpenId"=p_teacher
      and coalesce(kind,'lesson') in ('lesson','adhoc') and "startAt" between p_start and p_now
  ), expected as (
    select x->>0 as id from caches cross join lateral jsonb_array_elements(data->'rows') x
    cross join lateral (select public.fupan_row_teachers(x) as names) t
    left join public.classroom_lessons l on l."_id"=x->>0
    where (x->>1)::bigint between p_start and p_now and t.names && p_names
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
  from timetable t left join public.classroom_lessons l on l."_id"=t.id left join aliases a on a.name=t.teacher
  where t.starts>=1794326400000 and t.ends>t.starts and t.ends<=least(t.synced,(extract(epoch from now())*1000)::bigint-7200000)
    and coalesce(t.x->>9,'')='' and coalesce(t.x->>8,'') !~ '会议'
    and coalesce(t.x->>5,'') !~ '会议|咨询|到访|对接会|考试|模考|模测|^(空出|可排课|休息|请假|春节假期|课表确定|准备)$'
    and (jsonb_array_length(case when jsonb_typeof(t.x->3)='array' then t.x->3 else '[]' end)>0 or coalesce(t.x->>4,'')<>'')
  union all
  -- An actual unscheduled lesson between two missing schedules interrupts the run.
  select l."_id",l."startAt",l."teacherOpenId",l."teacherName",false from public.classroom_lessons l
    where l."startAt" between 1794326400000 and (extract(epoch from now())*1000)::bigint and coalesce(l.kind,'lesson') in ('lesson','adhoc')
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

notify pgrst,'reload schema';
commit;
