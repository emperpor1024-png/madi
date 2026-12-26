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
  -- 지난번에 본 것. 무엇이 새것인지 가리는 데만 쓴다.
  state jsonb not null default '{}',
  enabled boolean not null default true,
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_status text check (last_status in ('changed', 'same', 'failed')),
  last_error text,
  fails int not null default 0,
  created_at timestamptz not null default now(),
  check ((every_minutes is null) <> (at_time is null))
);
create index jobs_due on public.jobs (next_run_at) where enabled;

-- 알림의 내용. 푸시에는 싣지 않고, 기기가 로그인된 채로 가져간다.
create table public.alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  chat_id uuid references public.chats on delete cascade,
  title text not null,
  body text not null,
  taken boolean not null default false,
  created_at timestamptz not null default now()
);
create index alerts_waiting on public.alerts (user_id, created_at) where not taken;

create table public.push_subscriptions (
  endpoint text primary key,
  user_id uuid not null references auth.users on delete cascade,
  origin text not null,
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

alter table public.jobs enable row level security;
alter table public.alerts enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.push_keys enable row level security;
revoke all on public.jobs, public.alerts, public.push_subscriptions, public.push_keys from anon, authenticated;
grant select, insert, update, delete on public.jobs, public.alerts, public.push_subscriptions, public.push_keys to service_role;
grant select, insert, update, delete on public.jobs to authenticated;
create policy own on public.jobs for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- 나머지 셋에는 정책을 만들지 않는다. 서버 키만 접근한다.

-- 하루에 한 번 오래된 것을 치운다. 대화와 메모는 사용자의 것이라 건드리지 않는다.
create function public.clean_up() returns setof int
language plpgsql set search_path = '' as $$
begin
  delete from public.runs where started_at < now() - interval '90 days';
  delete from public.alerts where created_at < now() - interval '30 days';
  delete from public.oauth_transactions where expires_at < now();
  update public.approvals set args = '{}'
    where status = 'pending' and expires_at < now() and args <> '{}';
  update public.approvals set preview = jsonb_build_object('title', preview -> 'title', 'fields', '[]'::jsonb, 'confirm', '')
    where created_at < now() - interval '90 days' and preview -> 'fields' <> '[]'::jsonb;
end $$;
revoke execute on function public.clean_up() from public, anon, authenticated;
grant execute on function public.clean_up() to service_role;
