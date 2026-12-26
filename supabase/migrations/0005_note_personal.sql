-- 메일, 일정, GitHub을 읽은 뒤에 쓴 메모. 다른 대화에서 읽어도 사적인 내용으로 다룬다.
alter table public.notes add column personal boolean not null default false;
