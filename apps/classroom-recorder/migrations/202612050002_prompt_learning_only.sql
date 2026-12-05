begin;

-- 提示词 v7：课后任务只写学习任务、提问清单不收闲聊（Step Plan 盲评发现：老师请学生陪女儿练口语并付报酬被写成作业，ASMR、账号密码闲聊进了提问清单）
-- 以线上最新一版为底只换这两行；后台改过这两行（找不到原句）就不动。重复执行不会再加一版。
insert into public.classroom_prompts (version, rules, parent, report, meeting, "createdAt", "createdBy")
select p.version + 1, p.rules,
  replace(p.parent, '4️⃣ 课后任务：只有老师明确布置了作业才写，按老师说的原意，不添加。', '4️⃣ 课后任务：只有老师明确布置的学习任务（做题、背诵、复习、预习、写作等）才写，按老师说的原意，不添加；请学生帮忙、私事、报酬、和学习无关的安排都不算。'),
  replace(p.report, '- questions：学生主动提出的问题（不是回答老师的提问，也不是「听不清」「什么意思」这类），按时间顺序最多 5 个', '- questions：学生主动提出的、和本课学习有关的问题（不是回答老师的提问，不是「听不清」「什么意思」这类，也不是闲聊、私事、账号、报酬里的问题），按时间顺序最多 5 个'),
  p.meeting, (extract(epoch from now()) * 1000)::bigint, '课后任务只写学习任务、提问不收闲聊'
from (select * from public.classroom_prompts order by version desc limit 1) p
where strpos(p.parent, '4️⃣ 课后任务：只有老师明确布置了作业才写，按老师说的原意，不添加。') > 0 and strpos(p.report, '- questions：学生主动提出的问题（不是回答老师的提问，也不是「听不清」「什么意思」这类），按时间顺序最多 5 个') > 0
  and not exists (select 1 from public.classroom_prompts where "createdBy" = '课后任务只写学习任务、提问不收闲聊');

commit;
