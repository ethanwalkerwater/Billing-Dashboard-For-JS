-- 留学 CRM。所有读写都经云函数 abroad-api（service_role），浏览器 rdb() 一律读不到：
-- 每张表都开 RLS、不建任何 policy。权限（是否开通、是否管理员、公开链接只给白名单字段）在函数里判断。
-- 可重复执行。

create table if not exists public.abroad_members (
  user_id text primary key,                 -- CloudBase uid（飞书登录 fs_…）
  name text not null,
  role text check (role in ('admin', 'staff')),  -- null = 待开通
  active boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.abroad_students (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  current_school text,
  major text,
  graduation_date text,
  status text not null default 'consulting'
    check (status in ('consulting', 'writing', 'writing_complete', 'submitted', 'offer', 'visa', 'completed')),
  consultant text,
  writer text,
  channel text,                              -- 推荐渠道方
  commission_rate numeric(5, 2) not null default 0 check (commission_rate between 0 and 100),
  notes text,
  services jsonb not null default '[]',      -- [{type, qty}]
  service_teachers jsonb not null default '{}',
  writing_days int not null default 7 check (writing_days between 1 and 365),
  writing_started_at timestamptz,
  writing_deadline timestamptz,
  touched_at timestamptz not null default now(),   -- 最近一次资料更新（周报、列表用）
  created_at timestamptz not null default now()
);

create table if not exists public.abroad_applications (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  seq int not null default 1,
  apply_type text,
  school text,
  major text,
  link text,
  academic_req text,
  ielts_req text,
  app_status text,
  created_at timestamptz not null default now()
);
create index if not exists abroad_applications_student on public.abroad_applications(student_id);

create table if not exists public.abroad_scores (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  subject text not null,
  estimated text,
  actual text,
  created_at timestamptz not null default now()
);
create index if not exists abroad_scores_student on public.abroad_scores(student_id);

-- 进展日程：家长页展示的任务和里程碑
create table if not exists public.abroad_tasks (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  title text not null,
  due date,
  done_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists abroad_tasks_student on public.abroad_tasks(student_id);

-- 文件：对象在 Storage 桶 planning 的 abroad/ 前缀下，这里只存记录
create table if not exists public.abroad_files (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  kind text not null check (kind in ('writing', 'application', 'ps', 'rl', 'cv')),
  name text not null,
  path text not null,
  size bigint,
  uploaded_by text,
  created_at timestamptz not null default now()
);
create index if not exists abroad_files_student on public.abroad_files(student_id);

-- 账本：每笔收款，佣金按录入时的比例算好存下来（之后改学生的比例不影响旧账）
create table if not exists public.abroad_ledger (
  id uuid primary key default gen_random_uuid(),
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  paid_on date not null,
  amount numeric(12, 2) not null check (amount > 0),
  channel text,
  commission_rate numeric(5, 2) not null default 0 check (commission_rate between 0 and 100),
  commission numeric(12, 2) not null default 0 check (commission >= 0 and commission <= amount),
  notes text,
  created_by text,
  created_at timestamptz not null default now()
);
create index if not exists abroad_ledger_paid_on on public.abroad_ledger(paid_on);
create index if not exists abroad_ledger_student on public.abroad_ledger(student_id);

-- 外链：家长进度页、院校确认表、文书/申请材料上传。重新生成会换 token，旧链接失效
create table if not exists public.abroad_links (
  token text primary key,
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  kind text not null check (kind in ('progress', 'school_confirm', 'writing_files', 'application_files')),
  created_at timestamptz not null default now(),
  unique (student_id, kind)
);

-- 动态：云函数每次改学生资料时写一行（周报、学生页「动态」用）
create table if not exists public.abroad_logs (
  id bigint generated always as identity primary key,
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  at timestamptz not null default now(),
  actor text,
  kind text not null,
  text text not null
);
create index if not exists abroad_logs_at on public.abroad_logs(at);
create index if not exists abroad_logs_student on public.abroad_logs(student_id, at desc);

alter table public.abroad_members enable row level security;
alter table public.abroad_students enable row level security;
alter table public.abroad_applications enable row level security;
alter table public.abroad_scores enable row level security;
alter table public.abroad_tasks enable row level security;
alter table public.abroad_files enable row level security;
alter table public.abroad_ledger enable row level security;
alter table public.abroad_links enable row level security;
alter table public.abroad_logs enable row level security;

-- 周报定时器：每期（周二日期）一行，先存起止时刻（sent_at 为空 = 待发），发成功才写 sent_at
create table if not exists public.abroad_digest_runs (
  sent_on date primary key,
  sent_at timestamptz not null default now()
);
alter table public.abroad_digest_runs enable row level security;

-- 同一个 Storage 对象只能登记一次
create unique index if not exists abroad_files_path on public.abroad_files(path);

-- 记账防重：同一次「保存」带同一个 request_id，网络重试不会多记一笔
alter table public.abroad_ledger add column if not exists request_id uuid;
create unique index if not exists abroad_ledger_request on public.abroad_ledger(request_id);

-- 「最近更新」由数据库在同一个事务里维护，不依赖云函数另写一步（周报靠它判断有没有更新）
-- 收款、外链、动态不算进度，不碰 touched_at
create or replace function public.abroad_touch() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'abroad_students' then
    new.touched_at := now();
    return new;
  end if;
  -- 上传预留（pending）不算更新，登记成正式文件时才算。只有 abroad_files 有 pending 列，必须在内层 IF 里读，
  -- 写在同一个表达式里时其他表会在解析字段时报错（PL/pgSQL 不保证 AND 短路）
  if tg_table_name = 'abroad_files' then
    if tg_op = 'DELETE' then
      if old.pending then return null; end if;
    elsif new.pending then
      return null;
    end if;
  end if;
  update public.abroad_students set touched_at = now()
   where id = case when tg_op = 'DELETE' then old.student_id else new.student_id end;
  return null;
end $$;
drop trigger if exists abroad_touch on public.abroad_students;
create trigger abroad_touch before update on public.abroad_students for each row execute function public.abroad_touch();
drop trigger if exists abroad_touch on public.abroad_applications;
create trigger abroad_touch after insert or update or delete on public.abroad_applications for each row execute function public.abroad_touch();
drop trigger if exists abroad_touch on public.abroad_scores;
create trigger abroad_touch after insert or update or delete on public.abroad_scores for each row execute function public.abroad_touch();
drop trigger if exists abroad_touch on public.abroad_tasks;
create trigger abroad_touch after insert or update or delete on public.abroad_tasks for each row execute function public.abroad_touch();
drop trigger if exists abroad_touch on public.abroad_files;
create trigger abroad_touch after insert or update or delete on public.abroad_files for each row execute function public.abroad_touch();

-- 学生列表用的汇总：每个学生的缴费合计、最近一条待办。security_invoker：浏览器角色照样被底表 RLS 挡住
create or replace view public.abroad_paid with (security_invoker = true) as
  select student_id, sum(amount) as total, max(paid_on) as last_paid from public.abroad_ledger group by student_id;
create or replace view public.abroad_next_task with (security_invoker = true) as
  select distinct on (student_id) student_id, title, due from public.abroad_tasks
   where done_at is null order by student_id, due asc nulls last, created_at asc, id asc;
revoke all on public.abroad_paid, public.abroad_next_task from public, anon, authenticated;

-- 院校确认表提交：基本信息 + 志愿清单在一个事务里写完。志愿带 id 的必须属于这个学生（否则整单作废），
-- 没带 id 的新建；只删除「表单打开时看到过（p_seen）但这次没提交」的志愿，老师在学生填表期间新加的不会被删。
-- 按提交顺序重排。字段已在云函数里按白名单校验过。
drop function if exists public.abroad_school_confirm(uuid, jsonb, jsonb);
drop function if exists public.abroad_school_confirm(uuid, jsonb, jsonb, uuid[]);
drop function if exists public.abroad_school_confirm(uuid, jsonb, jsonb, uuid[], uuid); -- 返回值从 void 改成 boolean（是否第一次提交）
create or replace function public.abroad_school_confirm(p_student uuid, p_basic jsonb, p_apps jsonb, p_seen uuid[], p_request uuid) returns boolean
language plpgsql as $$
declare
  item jsonb;
  i int := 0;
  keep uuid[] := '{}';
  rid uuid;
begin
  -- 同一次提交重发（比如保存成功但手机没收到响应）直接返回，不再插一遍新志愿
  insert into public.abroad_form_submits (request_id, student_id) values (p_request, p_student) on conflict do nothing;
  if not found then return false; end if;
  update public.abroad_students set
    current_school  = case when p_basic ? 'current_school'  then p_basic->>'current_school'  else current_school end,
    major           = case when p_basic ? 'major'           then p_basic->>'major'           else major end,
    graduation_date = case when p_basic ? 'graduation_date' then p_basic->>'graduation_date' else graduation_date end
  where id = p_student;
  if not found then raise exception 'student not found'; end if;
  for item in select value from jsonb_array_elements(p_apps) loop
    i := i + 1;
    rid := nullif(item->>'id', '')::uuid;
    if rid is not null then
      update public.abroad_applications set seq = i, apply_type = item->>'apply_type', school = item->>'school', major = item->>'major',
        link = item->>'link', academic_req = item->>'academic_req', ielts_req = item->>'ielts_req'
       where id = rid and student_id = p_student;
      if not found then raise exception 'application % does not belong to student', rid; end if;
    else
      insert into public.abroad_applications (student_id, seq, apply_type, school, major, link, academic_req, ielts_req)
      values (p_student, i, item->>'apply_type', item->>'school', item->>'major', item->>'link', item->>'academic_req', item->>'ielts_req')
      returning id into rid;
    end if;
    keep := keep || rid;
  end loop;
  delete from public.abroad_applications where student_id = p_student and id = any(p_seen) and not (id = any(keep));
  -- 老师在学生填表期间新加的志愿接在学生提交的后面续号，不撞号
  update public.abroad_applications a set seq = i + r.n
    from (select id, row_number() over (order by seq, created_at, id) as n from public.abroad_applications
           where student_id = p_student and not (id = any(keep))) r
   where a.id = r.id;
  return true;
end $$;
revoke execute on function public.abroad_school_confirm(uuid, jsonb, jsonb, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.abroad_school_confirm(uuid, jsonb, jsonb, uuid[], uuid) to service_role;
revoke execute on function public.abroad_touch() from public, anon, authenticated;

alter table public.abroad_digest_runs add column if not exists window_until timestamptz;
alter table public.abroad_digest_runs add column if not exists window_since timestamptz;
alter table public.abroad_digest_runs alter column sent_at drop not null, alter column sent_at drop default;

-- 上传预留：签名时先占一行 pending=true（名额在签名时就算上，没登记的对象也有记录可清理），登记后改成 false
alter table public.abroad_files add column if not exists pending boolean not null default false;

-- 上传预留：锁住学生行再计数、插入，并发上传也不会超过名额
create or replace function public.abroad_reserve_files(p_student uuid, p_rows jsonb, p_max int) returns void
language plpgsql as $$
declare n int;
begin
  perform 1 from public.abroad_students where id = p_student for update;
  if not found then raise exception 'student not found'; end if;
  select count(*) into n from public.abroad_files where student_id = p_student;
  if n + jsonb_array_length(p_rows) > p_max then raise exception 'too many files'; end if;
  insert into public.abroad_files (student_id, kind, name, path, uploaded_by, pending)
  select p_student, r->>'kind', r->>'name', r->>'path', r->>'uploaded_by', true from jsonb_array_elements(p_rows) r;
end $$;
revoke execute on function public.abroad_reserve_files(uuid, jsonb, int) from public, anon, authenticated;
grant execute on function public.abroad_reserve_files(uuid, jsonb, int) to service_role;

-- 进度时间线：每次学生资料有更新（含子表经触发器回写 touched_at），在同一个事务里记一行「什么时候、当时在哪个阶段」。
-- 周报按截止时刻取数：截止后才改的资料、才结单的学生，不会影响已过去那一期的分组。
create table if not exists public.abroad_touches (
  id bigint generated always as identity primary key,
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  at timestamptz not null default now(),
  status text not null
);
create index if not exists abroad_touches_student_at on public.abroad_touches(student_id, at desc);
alter table public.abroad_touches enable row level security;

create or replace function public.abroad_touch_log() returns trigger language plpgsql as $$
begin
  insert into public.abroad_touches (student_id, status) values (new.id, new.status);
  return null;
end $$;
drop trigger if exists abroad_touch_log on public.abroad_students;
create trigger abroad_touch_log after insert or update on public.abroad_students for each row execute function public.abroad_touch_log();
revoke execute on function public.abroad_touch_log() from public, anon, authenticated;

-- 已有学生补一行起点（只补没有时间线的）
insert into public.abroad_touches (student_id, at, status)
select s.id, s.touched_at, s.status from public.abroad_students s
 where not exists (select 1 from public.abroad_touches t where t.student_id = s.id);

-- 周报取数：截止时刻前已建档的学生，截止时的阶段、截止前最后一次更新、窗口内有没有更新
create or replace function public.abroad_digest_state(p_since timestamptz, p_until timestamptz)
returns table (id uuid, name text, current_school text, status text, touched_at timestamptz, updated boolean)
language sql stable as $$
  select s.id, s.name, s.current_school,
         coalesce(last.status, s.status) as status,
         coalesce(last.at, s.created_at) as touched_at,
         exists (select 1 from public.abroad_touches t where t.student_id = s.id and t.at >= p_since and t.at < p_until) as updated
    from public.abroad_students s
    left join lateral (select t.status, t.at from public.abroad_touches t where t.student_id = s.id and t.at < p_until order by t.at desc limit 1) last on true
   where s.created_at < p_until
$$;
revoke execute on function public.abroad_digest_state(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.abroad_digest_state(timestamptz, timestamptz) to service_role;

-- 院校确认表防重：同一次提交（同一个 request_id）重发只生效一次
create table if not exists public.abroad_form_submits (
  request_id uuid primary key,
  student_id uuid not null references public.abroad_students(id) on delete cascade,
  at timestamptz not null default now()
);
alter table public.abroad_form_submits enable row level security;

-- 待清理的存储目录/对象：删学生后才传完的对象、过期清理删不掉的对象。到期后下次有人上传或删学生时再扫，扫空才删这一行
create table if not exists public.abroad_sweeps (
  prefix text primary key,
  due_at timestamptz not null
);
alter table public.abroad_sweeps enable row level security;

-- 删学生：同一个事务里登记待清理目录并删除（院校、日程、文件记录等级联）；对象在事务提交后由云函数删，删不掉的到期后再扫
create or replace function public.abroad_delete_student(p_student uuid, p_due timestamptz) returns boolean
language plpgsql as $$
begin
  insert into public.abroad_sweeps (prefix, due_at) values ('abroad/' || p_student || '/', p_due)
    on conflict (prefix) do update set due_at = greatest(public.abroad_sweeps.due_at, excluded.due_at);
  delete from public.abroad_students where id = p_student;
  return found;
end $$;
revoke execute on function public.abroad_delete_student(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.abroad_delete_student(uuid, timestamptz) to service_role;

-- 过期预留：删 pending 行（认领，和登记互斥）并把对象路径转进清理队列，同一个事务里，路径不会丢
-- p_due：签名失效时刻（可能还有在途上传），到那时才扫这个对象
-- 线上还留着早先迁移建的两参数版本（本文件已不再创建），旧云函数在调；新云函数上线后手动 drop function abroad_claim_stale(uuid, timestamptz)
create or replace function public.abroad_claim_stale(p_student uuid, p_before timestamptz, p_due timestamptz) returns int
language sql as $$
  with d as (delete from public.abroad_files where student_id = p_student and pending and created_at < p_before returning path),
       q as (insert into public.abroad_sweeps (prefix, due_at) select path, p_due from d on conflict (prefix) do nothing returning 1)
  select count(*)::int from d
$$;
revoke execute on function public.abroad_claim_stale(uuid, timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.abroad_claim_stale(uuid, timestamptz, timestamptz) to service_role;

-- 院校确认表（当前版本）：
-- 1. 提交编号绑定内容摘要：同编号同内容重发 = 'repeat'（算成功）；同编号内容变了 = 'changed'（第一次其实已保存，让学生重新载入核对）。
-- 2. 按字段合并：已有志愿只带「学生改过的字段 + 打开时的原值」（orig），只写这些字段；老师期间也改了同一字段 → 'conflict'。
--    已有志愿的序号保持老师排的（学生表单不能调序），新志愿接在最后。
--    学生移除的志愿只带打开时的版本号（abroad_app_ver：序号、申请状态和各字段的摘要），老师期间改过就不删 → 'conflict'。冲突时整单不写、提交编号作废。
-- 3. 值没变就不写（不刷新 touched_at，原样提交不算周报里的「有更新」）。
-- 线上旧云函数用的五参数版本先留着，新云函数上线后可删；中间几个没上线过的版本直接删。
alter table public.abroad_form_submits add column if not exists digest text;
drop function if exists public.abroad_school_confirm(uuid, jsonb, jsonb, uuid[], uuid, text);
drop function if exists public.abroad_school_confirm(uuid, jsonb, jsonb, jsonb, uuid[], uuid, text);

-- 志愿的版本号：公开页读取时带上，学生移除时原样交回，事务里核对
create or replace function public.abroad_app_ver(a public.abroad_applications) returns text
language sql immutable as $$
  select md5(concat_ws(chr(31), coalesce(a.seq::text, '∅'), coalesce(a.apply_type, '∅'), coalesce(a.school, '∅'), coalesce(a.major, '∅'),
    coalesce(a.link, '∅'), coalesce(a.academic_req, '∅'), coalesce(a.ielts_req, '∅'), coalesce(a.app_status, '∅')))
$$;
revoke execute on function public.abroad_app_ver(public.abroad_applications) from public, anon, authenticated;
grant execute on function public.abroad_app_ver(public.abroad_applications) to service_role;
-- 公开院校表读取用：白名单字段和版本号在同一行、同一次查询里取，避免两次读取之间老师改了内容
drop view if exists public.abroad_app_vers;
create or replace view public.abroad_app_public with (security_invoker = true) as
  select a.id, a.student_id, a.seq, a.created_at, a.apply_type, a.school, a.major, a.link, a.academic_req, a.ielts_req, a.app_status,
         public.abroad_app_ver(a) as ver
    from public.abroad_applications a;
revoke all on public.abroad_app_public from public, anon, authenticated;
grant select on public.abroad_app_public to service_role;

-- 单个字段的合并：学生没改 → 保持现值；学生改了、现值还是打开时的原值（或已经等于学生的值）→ 用学生的值；否则两边都改了 → 冲突
create or replace function public.abroad_merge_field(cur text, orig text, mine text) returns text
language plpgsql immutable as $$
begin
  if mine is not distinct from orig then return cur; end if;
  if cur is not distinct from orig or cur is not distinct from mine then return mine; end if;
  raise exception 'conflict';
end $$;
revoke execute on function public.abroad_merge_field(text, text, text) from public, anon, authenticated;
grant execute on function public.abroad_merge_field(text, text, text) to service_role;

create or replace function public.abroad_school_confirm(p_student uuid, p_basic jsonb, p_orig jsonb, p_apps jsonb, p_removed jsonb, p_request uuid, p_digest text) returns text
language plpgsql as $$
declare
  item jsonb;
  o jsonb;
  i int := 0;
  keep uuid[] := '{}';
  rid uuid;
  prev text;
  s public.abroad_students%rowtype;
  a public.abroad_applications%rowtype;
  v_school text; v_major text; v_grad text;
  v_type text; v_sch text; v_maj text; v_link text; v_acad text; v_ielts text;
begin
  insert into public.abroad_form_submits (request_id, student_id, digest) values (p_request, p_student, p_digest) on conflict do nothing;
  if not found then
    select digest into prev from public.abroad_form_submits where request_id = p_request;
    return case when prev is not distinct from p_digest then 'repeat' else 'changed' end;
  end if;
  select * into s from public.abroad_students where id = p_student for update;
  if not found then raise exception 'student not found'; end if;
  begin
    v_school := case when p_basic ? 'current_school' then public.abroad_merge_field(s.current_school, p_orig->>'current_school', p_basic->>'current_school') else s.current_school end;
    v_major := case when p_basic ? 'major' then public.abroad_merge_field(s.major, p_orig->>'major', p_basic->>'major') else s.major end;
    v_grad := case when p_basic ? 'graduation_date' then public.abroad_merge_field(s.graduation_date, p_orig->>'graduation_date', p_basic->>'graduation_date') else s.graduation_date end;
    if (s.current_school, s.major, s.graduation_date) is distinct from (v_school, v_major, v_grad) then
      update public.abroad_students set current_school = v_school, major = v_major, graduation_date = v_grad where id = p_student;
    end if;
    for item in select value from jsonb_array_elements(p_apps) loop
      i := i + 1;
      rid := nullif(item->>'id', '')::uuid;
      if rid is not null then
        select * into a from public.abroad_applications where id = rid and student_id = p_student for update;
        if not found then raise exception 'conflict'; end if; -- 老师期间删掉了这条
        o := coalesce(item->'orig', '{}'::jsonb);
        v_type := case when item ? 'apply_type' then public.abroad_merge_field(a.apply_type, o->>'apply_type', item->>'apply_type') else a.apply_type end;
        v_sch := case when item ? 'school' then public.abroad_merge_field(a.school, o->>'school', item->>'school') else a.school end;
        v_maj := case when item ? 'major' then public.abroad_merge_field(a.major, o->>'major', item->>'major') else a.major end;
        v_link := case when item ? 'link' then public.abroad_merge_field(a.link, o->>'link', item->>'link') else a.link end;
        v_acad := case when item ? 'academic_req' then public.abroad_merge_field(a.academic_req, o->>'academic_req', item->>'academic_req') else a.academic_req end;
        v_ielts := case when item ? 'ielts_req' then public.abroad_merge_field(a.ielts_req, o->>'ielts_req', item->>'ielts_req') else a.ielts_req end;
        if (a.apply_type, a.school, a.major, a.link, a.academic_req, a.ielts_req) is distinct from (v_type, v_sch, v_maj, v_link, v_acad, v_ielts) then
          update public.abroad_applications set apply_type = v_type, school = v_sch, major = v_maj, link = v_link, academic_req = v_acad, ielts_req = v_ielts where id = rid;
        end if;
      else
        insert into public.abroad_applications (student_id, seq, apply_type, school, major, link, academic_req, ielts_req)
        values (p_student, (select least(99, coalesce(max(seq), 0) + 1) from public.abroad_applications where student_id = p_student),
                item->>'apply_type', item->>'school', item->>'major', item->>'link', item->>'academic_req', item->>'ielts_req')
        returning id into rid;
      end if;
      keep := keep || rid;
    end loop;
    -- 学生移除的志愿：版本号对得上（老师期间没动过任何字段、序号、申请状态）才删；已经被删掉的跳过
    for item in select value from jsonb_array_elements(coalesce(p_removed, '[]'::jsonb)) loop
      rid := nullif(item->>'id', '')::uuid;
      continue when rid is null or rid = any(keep);
      select * into a from public.abroad_applications where id = rid and student_id = p_student for update;
      continue when not found;
      if public.abroad_app_ver(a) is distinct from item->>'ver' then raise exception 'conflict'; end if;
      delete from public.abroad_applications where id = rid;
    end loop;
  exception when raise_exception then
    if sqlerrm = 'conflict' then
      delete from public.abroad_form_submits where request_id = p_request; -- 没写成，编号作废，学生核对后可以再交
      return 'conflict';
    end if;
    raise;
  end;
  return 'first';
end $$;
revoke execute on function public.abroad_school_confirm(uuid, jsonb, jsonb, jsonb, jsonb, uuid, text) from public, anon, authenticated;
grant execute on function public.abroad_school_confirm(uuid, jsonb, jsonb, jsonb, jsonb, uuid, text) to service_role;

-- 周报：第一次生成某一期时把要发的正文存下，重试原样发（截止后改名、删学生都不影响这一期）
alter table public.abroad_digest_runs add column if not exists content jsonb;

-- 长文（备注、学术要求）的摘要列：后台保存的乐观锁用它做原子核对（长文原值不放进 URL）
alter table public.abroad_students add column if not exists notes_md5 text generated always as (md5(coalesce(notes, ''))) stored;
alter table public.abroad_applications add column if not exists academic_req_md5 text generated always as (md5(coalesce(academic_req, ''))) stored;
alter table public.abroad_ledger add column if not exists notes_md5 text generated always as (md5(coalesce(notes, ''))) stored;

-- 「添加常用日程」：锁住学生行，确认还没有任何日程才插入，返回插入条数（0 = 已经有日程，没加）
create or replace function public.abroad_add_template(p_student uuid, p_rows jsonb) returns int
language plpgsql as $$
declare n int;
begin
  perform 1 from public.abroad_students where id = p_student for update;
  if not found then raise exception 'student not found'; end if;
  if exists (select 1 from public.abroad_tasks where student_id = p_student) then return 0; end if;
  -- 按模板顺序给建档时间各错开 1 毫秒：后台和家长页按 created_at 排，同批没有截止日也保持模板顺序
  insert into public.abroad_tasks (student_id, title, created_at)
  select p_student, t.r->>'title', now() + (t.ord * interval '1 millisecond') from jsonb_array_elements(p_rows) with ordinality as t(r, ord);
  get diagnostics n = row_count;
  return n;
end $$;
revoke execute on function public.abroad_add_template(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.abroad_add_template(uuid, jsonb) to service_role;

-- 后台新增志愿防重：每条新草稿一个编号，重发只入库一条
alter table public.abroad_applications add column if not exists request_id uuid;
create unique index if not exists abroad_applications_request on public.abroad_applications(request_id);

-- 新建学生、新增成绩、新增日程也防重：每份草稿一个编号
alter table public.abroad_students add column if not exists request_id uuid;
create unique index if not exists abroad_students_request on public.abroad_students(request_id);
alter table public.abroad_scores add column if not exists request_id uuid;
create unique index if not exists abroad_scores_request on public.abroad_scores(request_id);
alter table public.abroad_tasks add column if not exists request_id uuid;
create unique index if not exists abroad_tasks_request on public.abroad_tasks(request_id);
