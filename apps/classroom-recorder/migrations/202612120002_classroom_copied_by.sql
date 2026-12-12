-- 课表「老师」改多选（2026-12）：「已复制家长总结」按老师各自记。
-- copied 仍表示录课老师本人复制过（旧数据照此理解，不回填）；合上的课课表上其他复制过的老师，openId 记在 copiedBy（jsonb 数组）。
-- 先执行本迁移，再部署 classroom-api（新云函数会 select 这一列）。可重复执行。
alter table public.classroom_lessons add column if not exists "copiedBy" jsonb;
notify pgrst,'reload schema';
