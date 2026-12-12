-- 薪资预警「学生」弹层按学员记录 ID 标出排课黑名单学生：每位老师每月存 学员ID → {name, code, lessons}。
-- 只加列，旧数据下次同步时补上。
alter table public.income_teacher_months add column if not exists student_lessons jsonb not null default '{}'::jsonb;
