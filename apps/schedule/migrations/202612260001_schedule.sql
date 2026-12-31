-- 菁仕课表。所有读写都经云函数 schedule-api（service_role）：每张表开 RLS、不建任何 policy，浏览器和小程序直连一律读不到。
-- 按身份裁剪（家长、老师看不到单价和取消档位）在函数里做，见 src/server/api.ts。可重复执行。

create table if not exists public.sched_entries (
  id text primary key,
  kind text not null check (kind in ('one','group','drill','evening','exam','team','duo','parent','consult','block')),
  title text not null,
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  place text not null default '',
  seats jsonb not null,                -- 一个席位 = 飞书一行，形状见 src/domain/types.ts 的 Seat
  rids text[] not null default '{}',   -- 席位里的 record_id，按飞书行号反查用
  series_id text,
  rev int not null check (rev > 0),
  updated_at timestamptz not null default now()
);
create index if not exists sched_entries_time on public.sched_entries (starts_at, ends_at);
create index if not exists sched_entries_rids on public.sched_entries using gin (rids);

create table if not exists public.sched_logs (
  id text primary key,
  at timestamptz not null,
  actor text not null default '',
  via text not null,
  summary text not null,
  entry_id text not null,
  before jsonb,
  after jsonb
);
create index if not exists sched_logs_at on public.sched_logs (at desc);
create index if not exists sched_logs_entry on public.sched_logs (entry_id, at desc);

-- 每次保存一个编号：网络断了重发同一个编号，不会改两遍
create table if not exists public.sched_ops (
  id text primary key,
  state text not null check (state in ('pending','done')),
  actor text not null default '',
  result jsonb,
  created_at timestamptz not null default now()
);

create table if not exists public.sched_plans (
  id text primary key,
  student_id text not null,
  month text not null check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status text not null check (status in ('draft','sent','changes','confirmed','published')),
  rev int not null check (rev > 0),
  data jsonb not null,                 -- 整份草稿，形状见 Plan
  updated_at timestamptz not null default now(),
  unique (student_id, month)
);
create index if not exists sched_plans_month on public.sched_plans (month);

create table if not exists public.sched_requests (
  id text primary key,
  entry_id text not null,
  person_id text not null,
  status text not null check (status in ('open','done','rejected','withdrawn')),
  created_at timestamptz not null,
  data jsonb not null
);
create index if not exists sched_requests_at on public.sched_requests (created_at desc);
-- 同一个人对同一节课只能有一条没处理的申请
create unique index if not exists sched_requests_open on public.sched_requests (entry_id, person_id) where status = 'open';

create table if not exists public.sched_accounts (
  id text primary key,
  feishu_uid text unique,
  data jsonb not null,                 -- Account；邀请码只存哈希
  updated_at timestamptz not null default now()
);

-- 名单和设置各一行
create table if not exists public.sched_kv (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['sched_entries','sched_logs','sched_ops','sched_plans','sched_requests','sched_accounts','sched_kv'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- 日程、操作记录、草稿一起成功或一起不变。任何一处版本对不上就什么都不写，返回 false。
create or replace function public.sched_commit(c jsonb) returns boolean
language plpgsql security invoker set search_path = public as $$
declare
  e jsonb;
  cur int;
begin
  -- 固定顺序加锁，两次保存交叉改同几个日程时不会互相等死
  perform 1 from sched_entries where id in (
    select x->>'id' from jsonb_array_elements(coalesce(c->'upserts','[]')) x
    union select x->>'id' from jsonb_array_elements(coalesce(c->'removes','[]')) x
  ) order by id for update;

  for e in select * from jsonb_array_elements(coalesce(c->'upserts','[]')) loop
    select rev into cur from sched_entries where id = e->>'id';
    if coalesce(cur, 0) <> (e->>'rev')::int - 1 then return false; end if;
  end loop;
  for e in select * from jsonb_array_elements(coalesce(c->'removes','[]')) loop
    select rev into cur from sched_entries where id = e->>'id';
    if cur is distinct from (e->>'rev')::int then return false; end if;
  end loop;
  if jsonb_typeof(c->'plan') = 'object' then
    select rev into cur from sched_plans where id = c->'plan'->>'id' for update;
    if cur is distinct from (c->'plan'->>'rev')::int - 1 then return false; end if;
  end if;

  insert into sched_entries (id, kind, title, starts_at, ends_at, place, seats, rids, series_id, rev, updated_at)
  select x->>'id', x->>'kind', x->>'title', to_timestamp((x->>'startsAt')::numeric / 1000), to_timestamp((x->>'endsAt')::numeric / 1000),
         coalesce(x->>'place',''), x->'seats',
         array(select s->>'rid' from jsonb_array_elements(x->'seats') s where s->>'rid' is not null),
         x->>'seriesId', (x->>'rev')::int, now()
  from jsonb_array_elements(coalesce(c->'upserts','[]')) x
  on conflict (id) do update set kind = excluded.kind, title = excluded.title, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
    place = excluded.place, seats = excluded.seats, rids = excluded.rids, series_id = excluded.series_id, rev = excluded.rev, updated_at = now();

  delete from sched_entries where id in (select x->>'id' from jsonb_array_elements(coalesce(c->'removes','[]')) x);

  insert into sched_logs (id, at, actor, via, summary, entry_id, before, after)
  select x->>'id', to_timestamp((x->>'at')::numeric / 1000), coalesce(x->>'actor',''), x->>'via', x->>'summary', x->>'entryId', nullif(x->'before','null'), nullif(x->'after','null')
  from jsonb_array_elements(coalesce(c->'logs','[]')) x;

  if jsonb_typeof(c->'op') = 'object' then
    insert into sched_ops (id, state, actor, result) values (c->'op'->>'id', c->'op'->>'state', coalesce(c->'op'->>'actor',''), c->'op'->'result')
    on conflict (id) do update set state = excluded.state, result = excluded.result;
  end if;
  if jsonb_typeof(c->'plan') = 'object' then
    update sched_plans set status = c->'plan'->>'status', rev = (c->'plan'->>'rev')::int, data = c->'plan', updated_at = now() where id = c->'plan'->>'id';
  end if;
  return true;
end $$;
revoke all on function public.sched_commit(jsonb) from public, anon, authenticated;
grant execute on function public.sched_commit(jsonb) to service_role;
