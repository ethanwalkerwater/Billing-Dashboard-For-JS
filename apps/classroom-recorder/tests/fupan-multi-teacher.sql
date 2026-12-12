-- Synthetic data only; the runner creates a private local PostgreSQL cluster.
-- 合上的课（课表「老师」多选）：谁都没录时课表上每位老师都算漏录
begin;
do $$
declare
  a bigint:=1794358800000; row_count int; who text;
begin
  -- 认人靠以前录过的课（在试点开始前，不进连续缺录的计算）
  insert into classroom_lessons("_id","teacherOpenId","teacherName",course,"startAt","endAt",stage,"createdAt","updatedAt")
    values ('recIdZhang','coZhang','张合','模拟课程',0,1,'done',0,0),('recIdLi','coLi','李合','模拟课程',0,1,'done',0,0),
           ('recIdWang','oldWang','王旧','模拟课程',0,1,'done',0,0),('recIdZhao','oldZhao','赵旧','模拟课程',0,1,'done',0,0),
           -- 张合的 App 建了档但一点录音都没收到：仍算谁都没录
           ('recCoA','coZhang','张合','模拟课程',a,a+3600000,'empty',0,0);
  insert into wb_cache(key,data,"syncedAt") values('m:2026-11',jsonb_build_object('h','synthetic','rows',jsonb_build_array(
    -- 新快照：第 7 项是第一位老师，第 12 项是全部老师
    jsonb_build_array('recCoA',a,a+3600000,jsonb_build_array('示例'),'','物理','张合','','','',0,jsonb_build_array('张合','李合')),
    jsonb_build_array('recCoB',a+86400000,a+86400000+3600000,jsonb_build_array('示例'),'','物理','张合','','','',0,jsonb_build_array('张合','李合')),
    -- 旧快照没有第 12 项，第 7 项是拼起来的「王旧+赵旧」
    jsonb_build_array('recOldA',a,a+3600000,jsonb_build_array('示例'),'','物理','王旧+赵旧','','','',0),
    jsonb_build_array('recOldB',a+86400000,a+86400000+3600000,jsonb_build_array('示例'),'','物理','王旧+赵旧','','','',0),
    -- 两位老师都认不出人：只进按天汇总，而且只出现一次
    jsonb_build_array('recCoDay',a+172800000,a+172800000+3600000,jsonb_build_array('示例'),'','物理','孙单','','','',0,jsonb_build_array('孙单','周单'))
  )),a+500000000) on conflict(key) do update set data=excluded.data,"syncedAt"=excluded."syncedAt";

  select string_agg(m.who,'|' order by m.who) into who from fupan_missing_days m where priority='重要';
  if who is distinct from '张合、李合|王旧、赵旧' then raise exception '合课连续缺录没有算到每位老师：%',who; end if;
  if exists(select from fupan_missing_days where priority='重要' and n<>2) then raise exception '合课连续缺录节数不对'; end if;
  if (select count(*) from fupan_missing_days m cross join jsonb_array_elements(m.members) member where member->>'lessonId'='recCoDay')<>1
     or (select n from fupan_missing_days m where m.members @> '[{"lessonId":"recCoDay"}]')<>1
    then raise exception '按天汇总里合课重复'; end if;
  select count(*) into row_count from fupan_missing_days m cross join jsonb_array_elements(m.members) member;
  if row_count<>5 or (select count(distinct member->>'lessonId') from fupan_missing_days m cross join jsonb_array_elements(m.members) member)<>5
    then raise exception '合课缺录重复或丢失'; end if;
  if (select count(*) from fupan_missing_days)<>(select count(distinct (lesson_id,source_hash)) from fupan_missing_days)
    then raise exception '同一待办键出现两次'; end if;

  -- 李合录上了第二节：两位老师的连续缺录都断开，第一节回到按天汇总
  insert into classroom_lessons("_id","teacherOpenId","teacherName",course,"startAt","endAt",stage,"createdAt","updatedAt","audioSec")
    values ('recCoB','coLi','李合','模拟课程',a+86400000,a+86400000+3600000,'done',0,0,3600);
  if exists(select from fupan_missing_days m where m.members @> '[{"lessonId":"recCoB"}]')
     or exists(select from fupan_missing_days m where priority='重要' and m.members @> '[{"lessonId":"recCoA"}]')
     or not exists(select from fupan_missing_days m where priority='一般' and m.members @> '[{"lessonId":"recCoA"}]')
    then raise exception '一位老师录了，合课仍算缺录'; end if;
end;
$$;
rollback;
