#!/usr/bin/env bash
# 列出最近走本机分人的面授课：转写走了 Step Plan 还是腾讯兜底（原因）、总结用的模型、报告链接。只读。
#   bash apps/classroom-recorder/scripts/step-plan-lessons.sh [天数，默认 1]
set -euo pipefail
days="${1:-1}"
PATH=/opt/homebrew/bin:$PATH tcb db execute -e jingshi-test-d5gp401i44a0fa7a7 --sql "
select to_char(to_timestamp(\"endAt\" / 1000) at time zone 'Asia/Shanghai', 'MM-DD HH24:MI') as 下课,
  \"teacherName\" as 老师, concat_ws(' · ', course, student) as 课程,
  stage as 阶段,
  case when diar->'fallback' is not null then '腾讯兜底：' || (diar->'fallback'->>'reason')
       when diar ? 'step' then 'Step Plan' || coalesce('（第 ' || (diar->'step'->>'attempt') || ' 次）', '')
       else '等待中' end as 转写,
  coalesce(\"summaryModel\", '-') as 总结,
  case when \"reportToken\" is not null then 'https://app.jsjy.asia/classroom/report.html?t=' || \"reportToken\" else '' end as 报告
from public.classroom_lessons
where diar->>'mode' = 'local' and \"createdAt\" > (extract(epoch from now()) * 1000 - ${days} * 86400000)
order by \"endAt\" desc" < /dev/null
