# Product

<!-- impeccable:product-schema 1 -->

Scope: 菁仕工作台 only (prototype at `docs/学生档案.html`). Other apps in this repo (课时账单, 老师收入, 家长报告, 菁仕课堂 …) are not covered here.

## Platform

web

## Users

- **老师**: part-time and full-time tutors at 菁仕教育, an offline tutoring institution for international-school students (IGCSE, A-Level, AP, IB, 雅思). They open the workbench before and after class to see their month of lessons and to pick up where the last lesson left off.
- **教务 (academic coordinators)**: manage all students. Once a month they mark every student and judge each course (keep, add, reduce, end), chase scheduling with parents, and work a follow-up list. Around 80 students per coordinator.
- **管理员**: the owner. Sees everything, can view any teacher's schedule, and owns the recording admin (former 菁仕课堂后台).

## Product Purpose

Give teachers a reason to open it every day (today's lessons, what was covered last time, what homework to check) and stop information loss when a student changes hands (consultant, coordinator, teacher A, teacher B). Success: a new teacher is ready for a first lesson in 5 minutes; a coordinator can say months later why a course was extended.

## Positioning

Every lesson in the schedule carries its own status and learning report, pulled from 菁仕课堂 classroom recordings. Feishu calendar already shows the schedule; the workbench is only worth opening because of what hangs on each lesson.

## Operating Context

- Schedule source of truth: Feishu base 「课程表管理」 (read only; edits stay in Feishu). Student roster: Feishu 「学员信息总表」; new students created in the workbench are written back there.
- Login is Feishu OAuth, same app as 菁仕课堂; teacher matched via 老师档案 「飞书账号」 then 「课表名」.
- Lesson reports, parent summaries and recordings come from 菁仕课堂 (CloudBase). Monthly reports are LLM summaries of a course's lesson reports, editable by the teacher, with a separate full-report web page.
- A teacher's students are derived from the schedule: taught in the last 90 days or already scheduled.
- Used on desktop at the desk; teachers sometimes check on phones.
- Live since 2026-10-30 at `https://app.jsjy.asia/classroom/workbench/` (code in `apps/classroom-recorder`, see its README「菁仕工作台」). Stage (阶段) lives only in the workbench because the Feishu roster has no stage field; 「排课提醒」 only seeds the default.

## Capabilities and Constraints

- Pages: 课表 (month calendar), 学员 (list with coordinator-defined columns, monthly values, bulk actions), student profile (概览, 课程与学情, 月度记录, 成绩, 资料, 跟进), 跟进, 录课管理 (admin), login.
- Roles change visibility: teachers never see commission fields (归属老师, 服务老师, 渠道) and only edit their own course's monthly report.
- No polling timers; data refreshes on open, with a manual refresh.
- Monthly marking is per subject (decided 2026-10-30): each course a student takes gets its own coordinator-defined 「标记」 and 「备注」 every month; there is no separate student-level mark or per-course 「判断」. The 学员 list shows one row per course, grouped by student, with a 「未标」 filter.

## Brand Commitments

- shadcn/ui look, following the official blocks (collapsible sidebar, Card, Badge, Data Table, Tabs, Sheet) at their standard sizes. Light mode only.
- Chinese UI copy: plain, whole sentences, no em dashes or arrows; avoid secondary labels and descriptions, let layout explain.

## Evidence on Hand

All student, teacher and lesson data in the prototype is fictional. No real student data may be copied into `docs/`.

## Product Principles

1. The lesson is the unit: status and learning context live on the lesson card and its detail.
2. Show what someone must act on; hide what is merely absent.
3. Feishu stays the source of truth for roster and schedule; the workbench never forks them.
4. AI drafts, people confirm: monthly reports and persona suggestions are written only after a teacher or coordinator accepts or edits them.

## Accessibility & Inclusion

The product owner is red-green color-blind. Status must never rely on red versus green; use blue / yellow / solid orange / gray and always pair color with text or shape. Keep text contrast high; avoid washed-out gray body text.
