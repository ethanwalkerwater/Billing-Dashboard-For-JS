begin;

-- 菁仕课堂与工作台查询提速索引：纯索引，不改表结构，不增加资源点，避免全表扫描与排序。

-- 后台课程列表（管理员按时间倒序分页；老师按自己 + 时间倒序分页）
create index if not exists classroom_lessons_start_desc_idx
  on public.classroom_lessons ("startAt" desc);

create index if not exists classroom_lessons_teacher_start_desc_idx
  on public.classroom_lessons ("teacherOpenId", "startAt" desc);

-- 工作台 boot / 月历拉取窗口内课程状态（stage <> 'empty' 且 kind in ('lesson', 'merged')）
create index if not exists classroom_lessons_wb_state_idx
  on public.classroom_lessons ("startAt")
  where stage <> 'empty' and kind in ('lesson', 'merged');

-- 后台表头筛选视图 classroom_lesson_people（覆盖索引，避免回表扫整张 classroom_lessons）
create index if not exists classroom_lessons_people_idx
  on public.classroom_lessons ("teacherOpenId", "teacherName", student);

-- 工作台学生档案：按学生查成绩与标记（原来 wb_marks 主键以 month 开头，按 student 查会全表扫描）
create index if not exists wb_grades_student_date_idx
  on public.wb_grades (student, date desc);

create index if not exists wb_marks_student_idx
  on public.wb_marks (student);

create index if not exists wb_todos_open_idx
  on public.wb_todos (done, "doneAt");

commit;
