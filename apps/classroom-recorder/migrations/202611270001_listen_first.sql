-- 0.1.16 总结先于学情：总结私信的固定正文 / uuid 和送达时间。可重复执行。
alter table public.classroom_lessons add column if not exists "notify" jsonb;
alter table public.classroom_lessons add column if not exists "notifiedAt" bigint;
-- 只给已经结束、不会再处理的课回填（不补发历史课）；还会重试的 failed、处理中的课保持空值，之后出了总结照常发第一条
update public.classroom_lessons set "notifiedAt" = "updatedAt"
-- notify 为空 = 没走过新流程的历史行：重复执行迁移也不会把上线后待补发的课标成已送达
where "notifiedAt" is null and "notify" is null and (stage in ('done', 'empty') or (stage = 'failed' and attempts >= 3));
