-- 本机分人 + 阶跃转写（内测）：每节课的分人模式、时间线、阶跃任务、兜底原因和兜底私信，见 src/server/local-diar.ts DiarState
alter table public.classroom_lessons add column if not exists diar jsonb;
