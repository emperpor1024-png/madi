-- 요일은 0(일요일)부터 6(토요일)까지만 받는다. 서버도 같은 것을 확인하지만, 주인은 직접 넣을 수도 있어 DB에서도 막는다.
alter table public.jobs add constraint jobs_weekdays_check check (weekdays <@ '{0,1,2,3,4,5,6}'::int[]);
