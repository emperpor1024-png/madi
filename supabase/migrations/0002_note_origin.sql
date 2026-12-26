-- 웹이나 메일을 읽은 뒤에 쓴 메모인지 남긴다. 그런 메모를 다시 읽으면 그때도 밖에서 온 글로 다룬다.
alter table public.notes add column outside boolean not null default false;
