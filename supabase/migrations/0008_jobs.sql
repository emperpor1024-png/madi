-- 정해진 때에 혼자 도는 일. remind 알림만, brief AI가 정리, watch AI가 변동 확인, mail과 github는 AI 없이 새 것만 확인.
create table public.jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  chat_id uuid references public.chats on delete set null,
  kind text not null check (kind in ('remind', 'brief', 'watch', 'mail', 'github')),
  title text not null check (length(title) between 1 and 100),
  detail text not null check (length(detail) between 1 and 2000),
  every_minutes int check (every_minutes between 10 and 10080),
  at_time text check (at_time ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  weekdays int[] not null default '{}',
  run_date date,
  -- 여기까지는 빠짐없이 확인했다. 성공했을 때만 앞으로 간다. 시도한 때(last_run_at)와 다르다.
  checked_until timestamptz not null default now(),
  -- 그 뒤로 이미 알린 것. 다시 읽어도 두 번 알리지 않게 한다.
  state jsonb not null default '{}',
  enabled boolean not null default true,
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_status text check (last_status in ('running', 'changed', 'same', 'failed')),
  last_error text,
  fails int not null default 0,
  created_at timestamptz not null default now(),
  check ((every_minutes is null) <> (at_time is null))
);
create index jobs_due on public.jobs (next_run_at) where enabled;

-- 알림의 내용. 푸시에는 싣지 않고, 기기가 로그인된 채로 가져간다.
create table public.alerts (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users on delete cascade,
  chat_id uuid references public.chats on delete cascade,
  title text not null,
  body text not null,
  created_at timestamptz not null default now()
);
create index alerts_user on public.alerts (user_id, id);

create table public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users on delete cascade,
  origin text not null,
  -- 이 기기가 어디까지 받아 갔는지. 기기마다 따로 센다.
  last_alert bigint not null default 0,
  created_at timestamptz not null default now()
);

-- 푸시 서비스에 우리 서버임을 증명하는 키. 처음 알림을 켤 때 서버가 만든다.
create table public.push_keys (
  id text primary key check (id = 'vapid'),
  public_key text not null,
  ciphertext text not null,
  iv text not null,
  key_version int not null
);

-- 혼자 도는 일이 그날 AI를 몇 번 썼는지. 실제 상한은 여기서 지킨다.
create table public.ai_days (
  user_id uuid not null references auth.users on delete cascade,
  day date not null,
  used int not null,
  primary key (user_id, day)
);

create table public.chores (name text primary key, day date not null);

alter table public.ai_days enable row level security;
alter table public.chores enable row level security;
alter table public.jobs enable row level security;
alter table public.alerts enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.push_keys enable row level security;
revoke all on public.jobs, public.alerts, public.push_subscriptions, public.push_keys, public.ai_days, public.chores from anon, authenticated;
grant select, insert, update, delete on public.jobs, public.alerts, public.push_subscriptions, public.push_keys, public.ai_days, public.chores to service_role;
-- 본인도 무엇을 언제 할지만 정한다. 처리 상태와 커서는 서버만 바꾼다. user_id는 넣을 수 없고 로그인한 사람으로 채워진다.
grant select, delete on public.jobs to authenticated;
grant insert (kind, title, detail, every_minutes, at_time, weekdays, run_date, next_run_at) on public.jobs to authenticated;
grant update (enabled, next_run_at) on public.jobs to authenticated;
create policy own on public.jobs for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- 나머지에는 정책을 만들지 않는다. 서버 키만 접근한다.

-- 상한에 닿지 않았을 때만 하나를 센다. 한 문장이라 동시에 불려도 상한을 넘지 않는다.
create function public.use_ai_run(p_user uuid, p_cap int) returns boolean
language plpgsql set search_path = '' as $$
begin
  insert into public.ai_days as d (user_id, day, used) values (p_user, (now() at time zone 'Asia/Seoul')::date, 1)
    on conflict (user_id, day) do update set used = d.used + 1 where d.used < p_cap;
  return found;
end $$;

-- 결과, 알림, 기록, 커서를 한 번에 남긴다. 하나라도 못 남기면 모두 없던 일이 되어 다음에 그대로 다시 한다.
-- 이미 끝난 차례(p_started)로 다시 부르면 아무것도 하지 않고 그때의 결과를 돌려준다.
create function public.finish_job(
  p_job uuid, p_user uuid, p_started timestamptz, p_text text, p_meta jsonb, p_state jsonb, p_checked timestamptz, p_again boolean
) returns table (chat uuid, run uuid)
language plpgsql set search_path = '' as $$
declare
  j public.jobs;
begin
  update public.jobs set last_status = case when p_text is null then 'same' else 'changed' end, last_error = null, fails = 0,
      state = p_state, checked_until = greatest(checked_until, p_checked),
      next_run_at = case when p_again then now() else next_run_at end
    where id = p_job and user_id = p_user and last_status = 'running' and last_run_at = p_started
    returning * into j;
  if j.id is null then
    return query select r.chat_id, r.id from public.runs r
      where r.user_id = p_user and r.started_at = p_started and r.status = 'succeeded' and r.tool like 'job\_%' and p_text is not null limit 1;
    return;
  end if;
  if p_text is null then return; end if;
  chat := j.chat_id;
  if chat is null then
    insert into public.chats (user_id, title) values (p_user, j.title) returning id into chat;
    update public.jobs set chat_id = chat where id = p_job;
  end if;
  insert into public.messages (user_id, chat_id, role, content, meta) values (p_user, chat, 'assistant', p_text, p_meta);
  update public.chats set updated_at = now() where id = chat;
  insert into public.alerts (user_id, chat_id, title, body)
    values (p_user, chat, j.title, left(regexp_replace(translate(p_text, '*#`', ''), '\s+', ' ', 'g'), 300));
  insert into public.runs (user_id, chat_id, tool, input, status, output, started_at, finished_at)
    values (p_user, chat, 'job_' || j.kind, '{}', 'succeeded', '{"summary": "대화에 남겼습니다."}', p_started, now()) returning id into run;
  return next;
end $$;

-- 이 기기가 아직 받지 않은 알림만 준다. 다른 기기가 먼저 받아 가도 상관없다.
create function public.take_alerts(p_user uuid, p_endpoint text) returns table (id bigint, title text, body text, chat_id uuid)
language plpgsql set search_path = '' as $$
declare
  seen bigint;
begin
  select s.last_alert into seen from public.push_subscriptions s where s.endpoint = p_endpoint and s.user_id = p_user for update;
  if not found then return; end if;
  return query select a.id, a.title, a.body, a.chat_id from public.alerts a where a.user_id = p_user and a.id > seen order by a.id desc limit 5;
  update public.push_subscriptions s set last_alert = greatest(seen, (select max(a.id) from public.alerts a where a.user_id = p_user))
    where s.endpoint = p_endpoint;
end $$;

-- 한 시간마다 불리고, 서울 새벽 3시가 지난 뒤 하루에 한 번만 일한다. 대화와 메모는 사용자의 것이라 건드리지 않는다.
create function public.clean_up() returns boolean
language plpgsql set search_path = '' as $$
declare
  today date := (now() at time zone 'Asia/Seoul' - interval '3 hours')::date;
begin
  insert into public.chores as c values ('clean_up', today)
    on conflict (name) do update set day = excluded.day where c.day < excluded.day;
  if not found then return false; end if;
  delete from public.runs where started_at < now() - interval '90 days';
  delete from public.alerts where created_at < now() - interval '30 days';
  delete from public.ai_days where day < today - 7;
  delete from public.oauth_transactions where expires_at < now();
  update public.approvals set args = '{}'
    where status = 'pending' and expires_at < now() and args <> '{}';
  update public.approvals set preview = jsonb_build_object('title', preview -> 'title', 'fields', '[]'::jsonb, 'confirm', '')
    where created_at < now() - interval '90 days' and preview -> 'fields' <> '[]'::jsonb;
  return true;
end $$;

revoke execute on function public.use_ai_run(uuid, int), public.take_alerts(uuid, text), public.clean_up(),
  public.finish_job(uuid, uuid, timestamptz, text, jsonb, jsonb, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.use_ai_run(uuid, int), public.take_alerts(uuid, text), public.clean_up(),
  public.finish_job(uuid, uuid, timestamptz, text, jsonb, jsonb, timestamptz, boolean) to service_role;
