-- 승인 카드를 만들 때 본 대상의 판(예: 일정의 etag). 그사이 대상이 바뀌었으면 실행하지 않는다.
alter table public.approvals add column pinned text;

-- 보냈는지 끝내 확인하지 못한 실행. 실패와 구분해야 사용자가 모르고 두 번 보내지 않는다.
alter table public.runs drop constraint runs_status_check;
alter table public.runs add constraint runs_status_check
  check (status in ('running', 'succeeded', 'failed', 'unknown'));
