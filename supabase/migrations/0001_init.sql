-- 마디 Step 1 스키마. 모든 테이블은 RLS가 켜져 있고, 허용하지 않은 것은 전부 막힌다.

create schema if not exists private;

-- 한 사람만 쓰는 앱이다. 첫 계정이 생기면 그 뒤의 가입은 DB가 거부한다.
create function private.only_one_owner() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(7230114);
  if exists (select 1 from auth.users) then
    raise exception 'signups are closed';
  end if;
  return new;
end $$;
revoke all on function private.only_one_owner() from public;
grant usage on schema private to supabase_auth_admin;
grant execute on function private.only_one_owner() to supabase_auth_admin;
create trigger only_one_owner before insert on auth.users
  for each row execute function private.only_one_owner();

create table public.chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  title text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create index chats_recent on public.chats (user_id, updated_at desc);

create table public.messages (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  chat_id uuid not null,
  role text not null check (role in ('user', 'assistant')),
  content text not null default '',
  meta jsonb not null default '{}',
  created_at timestamptz not null default now(),
  foreign key (chat_id, user_id) references public.chats (id, user_id) on delete cascade
);
create index messages_chat on public.messages (chat_id, id);

create table public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  content text not null check (length(content) between 1 and 20000),
  tags text[] not null default '{}',
  created_at timestamptz not null default now()
);
create index notes_recent on public.notes (user_id, created_at desc);

create table public.memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  kind text not null check (kind in ('preference', 'value', 'task', 'done')),
  key text not null check (length(key) between 1 and 200),
  value text not null check (length(value) between 1 and 2000),
  status text not null default 'active' check (status in ('active', 'archived')),
  updated_at timestamptz not null default now(),
  unique (user_id, kind, key)
);

create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  chat_id uuid not null,
  tool text not null,
  args jsonb not null,
  preview jsonb not null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'done', 'failed', 'cancelled')),
  error text,
  expires_at timestamptz not null default now() + interval '24 hours',
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  foreign key (chat_id, user_id) references public.chats (id, user_id) on delete cascade
);
create index approvals_chat on public.approvals (chat_id, created_at);

create table public.runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  chat_id uuid references public.chats on delete set null,
  approval_id uuid references public.approvals on delete set null,
  retry_of uuid references public.runs on delete set null,
  tool text not null,
  status text not null default 'running' check (status in ('running', 'succeeded', 'failed')),
  input jsonb not null default '{}',
  output jsonb,
  error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);
create index runs_recent on public.runs (user_id, started_at desc);

create table public.secrets (
  user_id uuid not null references auth.users on delete cascade,
  provider text not null check (provider in ('gemini', 'groq', 'openai', 'tavily')),
  ciphertext text not null,
  iv text not null,
  model text,
  active boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (user_id, provider)
);

alter table public.chats enable row level security;
alter table public.messages enable row level security;
alter table public.notes enable row level security;
alter table public.memories enable row level security;
alter table public.approvals enable row level security;
alter table public.runs enable row level security;
alter table public.secrets enable row level security;

-- 기본 권한을 걷어 내고 필요한 것만 다시 준다.
revoke all on public.chats, public.messages, public.notes, public.memories,
  public.approvals, public.runs, public.secrets from anon, authenticated;
grant select, insert, update, delete on public.chats, public.messages,
  public.notes, public.memories to authenticated;
grant select on public.approvals, public.runs to authenticated;
grant select, insert, update, delete on public.chats, public.messages, public.notes,
  public.memories, public.approvals, public.runs, public.secrets to service_role;

create policy own on public.chats for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own on public.messages for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own on public.notes for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own on public.memories for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy own_read on public.approvals for select to authenticated
  using (user_id = (select auth.uid()));
create policy own_read on public.runs for select to authenticated
  using (user_id = (select auth.uid()));
-- secrets에는 정책을 만들지 않는다. 서버 키만 접근한다.

-- 한국어는 조사 때문에 단어가 그대로 일치하지 않는다. 두 글자 조각이 겹치는 비율로 찾는다.
create function public.match_score(q text, doc text) returns real
language sql immutable set search_path = '' as $$
  with grams as (
    select distinct substr(w, i, 2) as g
    from regexp_split_to_table(lower(q), '[[:space:][:punct:]]+') as w,
      generate_series(1, greatest(length(w) - 1, 1)) as i
    where w <> ''
  )
  select coalesce(avg(case when strpos(lower(doc), g) > 0 then 1 else 0 end), 0)::real from grams
$$;

create function public.search_notes(q text, max_rows int default 8)
returns setof public.notes language sql stable set search_path = '' as $$
  select n.* from public.notes n
  where public.match_score(q, n.content || ' ' || array_to_string(n.tags, ' ')) >= 0.3
  order by public.match_score(q, n.content || ' ' || array_to_string(n.tags, ' ')) desc,
    n.created_at desc
  limit least(max_rows, 20)
$$;

-- 취향은 항상 최근 것부터 조금, 나머지는 이번 말과 관련 있는 것만 꺼낸다.
create function public.relevant_memories(q text)
returns setof public.memories language sql stable set search_path = '' as $$
  (select m.* from public.memories m
    where m.kind = 'preference' and m.status = 'active'
    order by m.updated_at desc limit 6)
  union all
  (select m.* from public.memories m
    where m.kind <> 'preference' and m.status = 'active'
      and public.match_score(m.key, q) >= 0.5
    order by public.match_score(m.key, q) desc, m.updated_at desc limit 6)
$$;

revoke all on function public.match_score(text, text), public.search_notes(text, int),
  public.relevant_memories(text) from public, anon;
grant execute on function public.match_score(text, text), public.search_notes(text, int),
  public.relevant_memories(text) to authenticated, service_role;
