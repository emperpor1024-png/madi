-- 한 대화에서는 한 번에 한 차례만 처리한다. turn_until이 지난 대화만 새로 잡을 수 있다.
alter table public.chats
  add column turn_id uuid,
  add column turn_until timestamptz not null default '-infinity';

-- 화면이 같은 말을 다시 보내도 한 번만 저장한다.
alter table public.messages add column request_id uuid;
create unique index messages_request on public.messages (user_id, request_id);

-- 실행이 끊겨 결과를 모르는 상태를 실패와 구분한다.
alter table public.approvals drop constraint approvals_status_check;
alter table public.approvals add constraint approvals_status_check
  check (status in ('pending', 'approved', 'done', 'failed', 'cancelled', 'unknown'));
