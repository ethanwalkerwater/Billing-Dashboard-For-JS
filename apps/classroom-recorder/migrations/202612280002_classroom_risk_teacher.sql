begin;
set local lock_timeout = '5s';

-- 1. 登录回跳白名单路径（仅后台管理/课堂回看使用，经 OAuth state 原子透传，跨标签页不丢失）
alter table public.classroom_auth add column if not exists next text;

-- 2. 合并分离的两个触发器为单一触发器：
--    消除 PostgreSQL 字母序竞态，锁定已有 source_hash 防止老师改转写导致风险点消失或历史课回退，
--    同时保留 kind 改为 meeting/merged 或清空转写时的清理与 superseded 标记。
drop trigger if exists classroom_content_review_enqueue on public.classroom_lessons;
drop trigger if exists fupan_track_source on public.classroom_lessons;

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
  h := encode(sha256(convert_to(coalesce(nullif(btrim(new."rawTranscript"), ''), new.transcript), 'UTF8')), 'hex');
  insert into public.fupan_sources (lesson_id, source_hash)
  values (new."_id", h)
  on conflict (lesson_id) do nothing;

  if new."startAt" >= 1794326400000 then
    insert into public.classroom_content_reviews as r (lesson_id, source_hash)
    values (new."_id", h)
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

-- 部分索引：仅覆盖含老师端提醒（约占全部课程 < 9%）的已完成复盘，避免无提醒课展开 JSONB 与回表
create index if not exists classroom_content_reviews_teacher_risk_idx
  on public.classroom_content_reviews (lesson_id, source_hash, version desc)
  where status = 'done' and findings @> '[{"teacher": true}]'::jsonb;

-- 3. 老师端只读风险查询函数（全部绕过 fupan_current_reviews 的 DISTINCT ON 优化屏障，直接命中索引）
--    统一过滤口径：
--    - 仅录课老师本人（l."teacherOpenId" = p_teacher）
--    - 仅最近保留期内且未删音（l."startAt" > greatest(p_since, 1794326400000) and l."audioDeletedAt" is null）
--    - 仅 lesson / adhoc（l.kind in ('lesson', 'adhoc')）
--    - 仅通过复查的 A/B/C 条目，排除 rule-*
--    - 仅过滤主管已排除（result = 'dismiss'，含 v1->v2 排除继承；不隐藏 v1 已 confirm/refer 的真风险）

-- 3a. 列表 RPC：不读 transcript / rawTranscript / evidence 大字段
create or replace function public.teacher_risk_lessons(p_teacher text, p_since bigint)
returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  with matched as (
    select
      l."_id" as lesson_id,
      l.student,
      l.course,
      l.kind,
      l."startAt" as start_at,
      l."endAt" as end_at,
      l."audioSec" as audio_sec,
      jsonb_agg(
        jsonb_build_object('id', f->>'id', 'type', f->>'teacherType')
        order by f->>'id'
      ) as items
    from public.classroom_lessons l
    join public.fupan_sources s on s.lesson_id = l."_id"
    cross join lateral (
      select r.source_hash, r.version, r.status, r.findings
      from public.classroom_content_reviews r
      where r.lesson_id = l."_id" and r.source_hash = s.source_hash
      order by (r.status = 'done') desc, r.version desc
      limit 1
    ) r
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(r.findings) = 'array' then r.findings else '[]'::jsonb end
    ) f
    left join public.fupan_decisions d
      on (d.lesson_id, d.source_hash, d.version, d.finding_id)
       = (l."_id", r.source_hash, r.version, f->>'id')
    where l."teacherOpenId" = p_teacher
      and l."startAt" > greatest(p_since, 1794326400000)
      and l."audioDeletedAt" is null
      and l.kind in ('lesson', 'adhoc')
      and r.status = 'done'
      and r.findings @> '[{"teacher": true}]'::jsonb
      and (f->'teacher') = 'true'::jsonb
      and (f->>'teacherType') in ('A', 'B', 'C')
      and coalesce(f->>'id', '') <> ''
      and (f->>'id') not like 'rule-%'
      and coalesce(d.result, '') <> 'dismiss'
      and not (
        r.version = 2 and d.lesson_id is null and exists (
          select 1 from public.fupan_decisions prior
          where (prior.lesson_id, prior.source_hash, prior.version, prior.finding_id)
              = (l."_id", r.source_hash, 1, f->>'id')
            and prior.result = 'dismiss'
        )
      )
    group by l."_id", l.student, l.course, l.kind, l."startAt", l."endAt", l."audioSec"
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'lessonId', m.lesson_id,
        'student', m.student,
        'course', m.course,
        'kind', m.kind,
        'startAt', m.start_at,
        'endAt', m.end_at,
        'audioSec', m.audio_sec,
        'items', m.items
      )
      order by m.start_at desc, m.lesson_id
    ),
    '[]'::jsonb
  )
  from matched m;
$$;

-- 3b. 批量计数 RPC：供 /lessons 与 docs/adhoc/merged 在同一 Promise.all 中并行调用
create or replace function public.teacher_risk_counts(p_teacher text, p_since bigint)
returns table(lesson_id text, risk_count integer)
language sql stable set search_path = pg_catalog, public as $$
  select
    l."_id" as lesson_id,
    count(*)::integer as risk_count
  from public.classroom_lessons l
  join public.fupan_sources s on s.lesson_id = l."_id"
  cross join lateral (
    select r.source_hash, r.version, r.status, r.findings
    from public.classroom_content_reviews r
    where r.lesson_id = l."_id" and r.source_hash = s.source_hash
    order by (r.status = 'done') desc, r.version desc
    limit 1
  ) r
  cross join lateral jsonb_array_elements(
    case when jsonb_typeof(r.findings) = 'array' then r.findings else '[]'::jsonb end
  ) f
  left join public.fupan_decisions d
    on (d.lesson_id, d.source_hash, d.version, d.finding_id)
     = (l."_id", r.source_hash, r.version, f->>'id')
  where l."teacherOpenId" = p_teacher
    and l."startAt" > greatest(p_since, 1794326400000)
    and l."audioDeletedAt" is null
    and l.kind in ('lesson', 'adhoc')
    and r.status = 'done'
    and (f->'teacher') = 'true'::jsonb
    and (f->>'teacherType') in ('A', 'B', 'C')
    and coalesce(f->>'id', '') <> ''
    and (f->>'id') not like 'rule-%'
    and coalesce(d.result, '') <> 'dismiss'
    and not (
      r.version = 2 and d.lesson_id is null and exists (
        select 1 from public.fupan_decisions prior
        where (prior.lesson_id, prior.source_hash, prior.version, prior.finding_id)
            = (l."_id", r.source_hash, 1, f->>'id')
          and prior.result = 'dismiss'
      )
    )
  group by l."_id";
$$;

-- 3c. 单节白名单条目 RPC：只返回老师可见白名单字段（绝不返回 priority/category/title/check/state/result/owner/note/history）
create or replace function public.teacher_risk_lesson_items(p_teacher text, p_lesson text, p_since bigint)
returns jsonb
language sql stable set search_path = pg_catalog, public as $$
  with latest as (
    select l."_id" as lesson_id, r.source_hash, r.version, r.status, r.findings
    from public.classroom_lessons l
    join public.fupan_sources s on s.lesson_id = l."_id"
    cross join lateral (
      select r.source_hash, r.version, r.status, r.findings
      from public.classroom_content_reviews r
      where r.lesson_id = l."_id" and r.source_hash = s.source_hash
      order by (r.status = 'done') desc, r.version desc
      limit 1
    ) r
    where l."_id" = p_lesson
      and l."teacherOpenId" = p_teacher
      and l."startAt" > greatest(p_since, 1794326400000)
      and l."audioDeletedAt" is null
      and l.kind in ('lesson', 'adhoc')
      and r.status = 'done'
      and r.findings @> '[{"teacher": true}]'::jsonb
    limit 1
  ),
  items as (
    select
      f->>'id' as id,
      f->>'teacherType' as type,
      coalesce(f->'evidence', '[]'::jsonb) as evidence,
      case when jsonb_typeof(f->'keyLines') = 'array' then f->'keyLines' else null end as key_lines
    from latest r
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(r.findings) = 'array' then r.findings else '[]'::jsonb end
    ) f
    left join public.fupan_decisions d
      on (d.lesson_id, d.source_hash, d.version, d.finding_id)
       = (r.lesson_id, r.source_hash, r.version, f->>'id')
    where (f->'teacher') = 'true'::jsonb
      and (f->>'teacherType') in ('A', 'B', 'C')
      and coalesce(f->>'id', '') <> ''
      and (f->>'id') not like 'rule-%'
      and coalesce(d.result, '') <> 'dismiss'
      and not (
        r.version = 2 and d.lesson_id is null and exists (
          select 1 from public.fupan_decisions prior
          where (prior.lesson_id, prior.source_hash, prior.version, prior.finding_id)
              = (r.lesson_id, r.source_hash, 1, f->>'id')
            and prior.result = 'dismiss'
        )
      )
  )
  select coalesce(
    (
      select jsonb_build_object(
        'sourceHash', r.source_hash,
        'version', r.version,
        'items', coalesce(
          (select jsonb_agg(
            jsonb_build_object('id', i.id, 'type', i.type, 'evidence', i.evidence, 'keyLines', i.key_lines)
          ) from items i),
          '[]'::jsonb
        )
      )
      from latest r
    ),
    jsonb_build_object('sourceHash', null, 'version', null, 'items', '[]'::jsonb)
  );
$$;

revoke all on function
  public.teacher_risk_lessons(text, bigint),
  public.teacher_risk_counts(text, bigint),
  public.teacher_risk_lesson_items(text, text, bigint)
  from public, anon, authenticated;

grant execute on function
  public.teacher_risk_lessons(text, bigint),
  public.teacher_risk_counts(text, bigint),
  public.teacher_risk_lesson_items(text, text, bigint)
  to service_role;

notify pgrst, 'reload schema';
commit;
