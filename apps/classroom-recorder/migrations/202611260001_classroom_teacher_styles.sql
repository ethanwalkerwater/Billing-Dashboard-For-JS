begin;

-- 老师自己的家长总结风格：一位老师一行，替换线上提示词里「家长总结」那一段；没有这一行 = 用通用版
create table if not exists public.classroom_teacher_styles (
  "teacherOpenId" text primary key,
  "teacherName" text not null default '',
  parent text not null,
  "updatedAt" bigint not null,
  "updatedBy" text not null default ''
);

-- 课程记下生成时用的风格版本（风格的 updatedAt），null = 通用版
alter table public.classroom_lessons add column if not exists "styleAt" bigint;

alter table public.classroom_teacher_styles enable row level security;
revoke all on public.classroom_teacher_styles from anon, authenticated;
-- 只有云函数（service_role）读写；每节课出总结都会读这张表
grant select, insert, update, delete on public.classroom_teacher_styles to service_role;

commit;
