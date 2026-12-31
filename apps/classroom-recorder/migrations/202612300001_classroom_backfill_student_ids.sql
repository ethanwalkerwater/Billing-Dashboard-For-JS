-- 回填历史课表课与合并反馈的 studentIds（2026-12-30）：
-- PR #64（202612290001）新增 studentIds 列并开启合并/替换强校验，但未回填存量行；
-- 且飞书 GET /records/:id 返回 [{ record_ids }] 而非 { link_record_ids }，导致新课也写入了 []。
--
-- 本迁移幂等、零新增定时器、一次性执行仅消耗约 1 个 5 分钟 PG 计费格（14.25 点），且严格遵循「宁缺毋滥、绝不误挂他人 ID」：
--   0. 若库里存在待回填的历史课表课，但 wb_cache 缺少有效 roster 快照（或 syncedAt <= 0 已被失效），立即中止（fail-closed）；
--   1. wb_cache 全月份快照里该 record_id 的 r[3] 绝无残缺/非字符串/空串元素，且非空 studentIds 始终唯一（无跨学生改派历史）；
--   2. 单学生课（studentIds 长度为 1，多人班课交人工核对）；
--   3. wb_cache 有效 roster 中该 studentId 存在且姓名精确一致、全校姓名唯一（排除同名异人），且建档时间 0 < created <= startAt；
--   4. 活跃 7 天合并窗口（宽留 8 天兼容上海零点）一律跳过 SQL，交由补漏脚本直查实时飞书 batch_get（彻底规避工作台 claim() 占锁态或过期缓存）；
--      8 天前历史课要求快照 syncedAt > 0 且 >= createdAt，且 startAt、endAt、course、location 全部精确一致；
--   5. 仅补齐 stage <> 'removed' 且当前 studentIds 为 NULL / [] 的行；不改动其他列，不触发业务触发器。
begin;
set local lock_timeout = '15s';

do $$
begin
  if exists (
    select 1 from public.classroom_lessons
    where coalesce(kind, 'lesson') = 'lesson'
      and stage <> 'removed'
      and public.manual_student_ids("studentIds") = '[]'::jsonb
  ) and not exists (
    select 1 from public.wb_cache
    where key = 'roster'
      and "syncedAt" > 0
      and jsonb_typeof(data->'rows') = 'array'
      and jsonb_array_length(data->'rows') > 0
  ) then
    raise exception 'wb_cache roster snapshot missing or invalidated; refresh /work/ and retry';
  end if;
end $$;

with wb_all as (
  select
    x->>0 as id,
    c."syncedAt" as synced_at,
    c.key as cache_key,
    case when x->>1 ~ '^[0-9]{13}$' then (x->>1)::bigint end as starts,
    case when x->>2 ~ '^[0-9]{13}$' then (x->>2)::bigint end as ends,
    case
      when jsonb_typeof(x->3) = 'array'
       and not exists (
         select 1
         from jsonb_array_elements(x->3) elem
         where jsonb_typeof(elem) <> 'string' or btrim(elem #>> '{}') = ''
       )
      then false
      else true
    end as malformed_sids,
    public.manual_student_ids(x->3) as sids,
    btrim(coalesce(x->>4, '')) as wb_student,
    btrim(coalesce(x->>5, '')) as wb_course,
    btrim(coalesce(x->>7, '')) as wb_location
  from public.wb_cache c
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(c.data->'rows') = 'array' then c.data->'rows' else '[]'::jsonb end
  ) x
  where c.key like 'm:%'
),
wb_consistent as (
  select
    id,
    count(distinct sids) filter (where sids <> '[]'::jsonb and not malformed_sids) as distinct_sids,
    bool_or(malformed_sids) as has_malformed_sids
  from wb_all
  group by id
),
wb_latest as (
  select distinct on (id) id, synced_at, starts, ends, malformed_sids, sids, wb_student, wb_course, wb_location
  from wb_all
  order by id, synced_at desc, cache_key desc
),
roster_rows as (
  select
    s->>'id' as sid,
    btrim(coalesce(s->>'name', '')) as rname,
    lower(btrim(coalesce(s->>'name', ''))) as rname_norm,
    case when s->>'created' ~ '^[0-9]{13}$' then (s->>'created')::bigint else 0 end as rcreated
  from public.wb_cache c
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(c.data->'rows') = 'array' then c.data->'rows' else '[]'::jsonb end
  ) s
  where c.key = 'roster'
    and c."syncedAt" > 0
    and nullif(btrim(coalesce(s->>'id', '')), '') is not null
    and nullif(btrim(coalesce(s->>'name', '')), '') is not null
),
roster_unique as (
  select r.sid, r.rname, r.rcreated
  from roster_rows r
  join (
    select rname_norm
    from roster_rows
    group by rname_norm
    having count(distinct sid) = 1
  ) u on u.rname_norm = r.rname_norm
)
update public.classroom_lessons l
set "studentIds" = w.sids
from wb_latest w
join wb_consistent wc on wc.id = w.id
join roster_unique ru on ru.sid = w.sids->>0
where l."_id" = w.id
  and coalesce(l.kind, 'lesson') = 'lesson'
  and l.stage <> 'removed'
  and public.manual_student_ids(l."studentIds") = '[]'::jsonb
  and not wc.has_malformed_sids
  and not w.malformed_sids
  and jsonb_array_length(w.sids) = 1
  and wc.distinct_sids = 1
  and nullif(btrim(coalesce(l.student, '')), '') is not null
  and btrim(l.student) = w.wb_student
  and btrim(l.student) = ru.rname
  and ru.rcreated > 0
  and ru.rcreated <= l."startAt"
  and w.synced_at > 0
  and w.synced_at >= l."createdAt"
  and l."startAt" < (extract(epoch from now()) * 1000)::bigint - 8 * 86400000
  and l."startAt" = w.starts
  and l."endAt" = w.ends
  and btrim(coalesce(l.course, '')) = w.wb_course
  and btrim(coalesce(l.location, '')) = w.wb_location;

with merged_target as (
  select
    m."_id",
    (array_agg(distinct public.manual_student_ids(s."studentIds")) filter (where coalesce(s.kind, 'lesson') = 'lesson'))[1] as sids
  from public.classroom_lessons m
  cross join lateral jsonb_array_elements_text(
    case when jsonb_typeof(m.sources) = 'array' then m.sources else '[]'::jsonb end
  ) src(id)
  left join public.classroom_lessons s on s."_id" = src.id and s.stage <> 'removed'
  where m.kind = 'merged'
    and m.stage <> 'removed'
    and public.manual_student_ids(m."studentIds") = '[]'::jsonb
  group by m."_id", m.student
  having count(*) filter (where s."_id" is null) = 0
     and count(*) filter (where coalesce(s.kind, 'lesson') = 'lesson') > 0
     and count(*) filter (
       where coalesce(s.kind, 'lesson') = 'lesson'
         and public.manual_student_ids(s."studentIds") = '[]'::jsonb
     ) = 0
     and count(distinct public.manual_student_ids(s."studentIds")) filter (where coalesce(s.kind, 'lesson') = 'lesson') = 1
     and (
       nullif(btrim(coalesce(m.student, '')), '') is null
       or count(*) filter (
         where coalesce(s.kind, 'lesson') = 'lesson'
           and btrim(coalesce(s.student, '')) = btrim(coalesce(m.student, ''))
       ) > 0
     )
)
update public.classroom_lessons m
set "studentIds" = t.sids
from merged_target t
where m."_id" = t."_id"
  and public.manual_student_ids(m."studentIds") = '[]'::jsonb;

commit;
