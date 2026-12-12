begin;

-- 课后总结用的模型（step-5 / deepseek / mixed）；step-5 中途失败后这节课后面几步都用 DeepSeek（回退闸跨调用保留）
alter table public.classroom_lessons add column if not exists "summaryModel" text;

commit;
