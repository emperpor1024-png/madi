-- 끝난 승인의 인자는 다시 쓰이지 않는다. 상태를 바꾸는 바로 그 UPDATE에서 지워, 상태만 바뀌고 내용이 남는 일이 없게 한다.
-- preview는 사용자가 무엇을 승인했는지 다시 보는 기록이라 대화를 지울 때까지 남긴다.
create function public.clear_settled_args() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.args := '{}';
  return new;
end $$;
create trigger clear_settled_args before update on public.approvals
  for each row when (new.status in ('done', 'failed', 'cancelled', 'unknown'))
  execute function public.clear_settled_args();

-- 답을 저장하는 INSERT와 함께 처리한다. 지우지 못하면 답도 저장되지 않으므로 조용히 남는 사본이 없다.
-- 끊긴 차례(meta.error)는 다시 시도할 때 인자가 필요하므로 그대로 둔다.
create function public.forget_copies() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.approvals set args = '{}'
    where user_id = new.user_id and status = 'pending' and expires_at < now() and args <> '{}';
  if new.meta ->> 'personal' = 'true' and not new.meta ? 'error' then
    update public.runs
      set input = '{}', output = case when output ? 'summary' then jsonb_build_object('summary', output -> 'summary') end
      where user_id = new.user_id and chat_id = new.chat_id and status <> 'running';
  end if;
  return null;
end $$;
revoke execute on function public.clear_settled_args(), public.forget_copies() from public, anon, authenticated;
create trigger forget_copies after insert on public.messages
  for each row when (new.role = 'assistant') execute function public.forget_copies();

update public.approvals set args = '{}' where status in ('done', 'failed', 'cancelled', 'unknown');
