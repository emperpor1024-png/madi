-- 외부 서비스 연결. 토큰은 암호문으로만 두고 서버 키만 접근한다.
create table public.connections (
  id uuid primary key,
  user_id uuid not null references auth.users on delete cascade,
  provider text not null check (provider in ('google', 'github')),
  account text not null,
  scopes text[] not null default '{}',
  ciphertext text not null,
  iv text not null,
  key_version int not null,
  status text not null default 'active' check (status in ('active', 'expired')),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (user_id, provider)
);

-- 로그인 화면을 다녀오는 동안의 기록. 돌아오면 지우면서 읽으므로 한 번만 쓸 수 있다.
create table public.oauth_transactions (
  state_hash text primary key,
  browser_hash text not null,
  user_id uuid not null references auth.users on delete cascade,
  provider text not null check (provider in ('google')),
  ciphertext text not null,
  iv text not null,
  key_version int not null,
  expires_at timestamptz not null
);

create table public.settings (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  -- 고른 AI가 멈췄을 때. public이면 메일, 일정, GitHub이 나온 대화는 다른 AI로 보내지 않는다.
  switch_ai text not null default 'public' check (switch_ai in ('always', 'public', 'never'))
);

alter table public.secrets add column key_version int not null default 1;

alter table public.connections enable row level security;
alter table public.oauth_transactions enable row level security;
alter table public.settings enable row level security;
revoke all on public.connections, public.oauth_transactions, public.settings from anon, authenticated;
grant select, insert, update, delete on public.connections, public.oauth_transactions, public.settings to service_role;
grant select, insert, update on public.settings to authenticated;
create policy own on public.settings for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
-- connections와 oauth_transactions에는 정책을 만들지 않는다. 서버 키만 접근한다.
