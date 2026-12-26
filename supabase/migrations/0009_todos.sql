-- 할 일. 메모와 같이 남의 글을 읽은 뒤 적었는지, 사적인 내용이 섞였는지를 함께 남긴다.
create table public.todos (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  title text not null check (length(title) between 1 and 300),
  due_on date,
  due_at text check (due_at ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  done_at timestamptz,
  outside boolean not null default false,
  personal boolean not null default false,
  created_at timestamptz not null default now(),
  check (due_at is null or due_on is not null)
);
create index todos_open on public.todos (user_id, due_on) where done_at is null;
create index todos_done on public.todos (user_id, done_at desc) where done_at is not null;
alter table public.todos enable row level security;
revoke all on public.todos from anon, authenticated;
grant select, insert, update, delete on public.todos to authenticated, service_role;
create policy own on public.todos for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- 실행 기록에 어느 자동 작업이었는지 남긴다. 같은 때 시작한 다른 작업의 기록을 돌려주지 않고, 화면에서 다시 할 수도 있다.
create or replace function public.finish_job(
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
      where r.user_id = p_user and r.started_at = p_started and r.status = 'succeeded' and r.input ->> 'job' = p_job::text and p_text is not null limit 1;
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
    values (p_user, chat, 'job_' || j.kind, jsonb_build_object('job', p_job), 'succeeded', '{"summary": "대화에 남겼습니다."}', p_started, now()) returning id into run;
  return next;
end $$;

-- 쓰지 않는다. 기기가 띄운 뒤에 받았다고 알리는 방식으로 바뀌었다.
drop function public.take_alerts(uuid, text);

-- 실행하지 못한 일의 인자는 다시 할 수 있게 이레 동안 둔다. 같은 내용이 미리보기에 이미 남아 있다. 나머지는 끝나는 순간 지운다.
drop trigger clear_settled_args on public.approvals;
create trigger clear_settled_args before update on public.approvals
  for each row when (new.status in ('done', 'cancelled', 'unknown'))
  execute function public.clear_settled_args();

create or replace function public.clean_up() returns boolean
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
  update public.approvals set args = '{}'
    where status = 'failed' and decided_at < now() - interval '7 days' and args <> '{}';
  update public.approvals set preview = jsonb_build_object('title', preview -> 'title', 'fields', '[]'::jsonb, 'confirm', '')
    where created_at < now() - interval '90 days' and preview -> 'fields' <> '[]'::jsonb;
  return true;
end $$;
