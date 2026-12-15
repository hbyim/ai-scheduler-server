-- 003_merge_default_spaces.sql
-- 이관 시 만든 기본 스페이스(personal/work)가 기존 커스텀 스페이스(개인/업무)와
-- 이름이 겹쳐 중복으로 보이는 문제를 정리한다.
-- 기본 스페이스에 배정된 일정을 같은 이름의 커스텀 스페이스로 옮긴 뒤
-- 기본 스페이스를 삭제한다. 재실행해도 안전하다.

do $$
declare
  owner_id uuid;
  pair record;
  from_id uuid;
  to_id uuid;
begin
  select id into owner_id from auth.users where email = 'yim.hongbin@gmail.com';
  if owner_id is null then
    raise exception 'auth.users에서 yim.hongbin@gmail.com 계정을 찾지 못했습니다.';
  end if;

  for pair in
    select * from (values ('personal', '개인'), ('work', '업무')) as t(legacy, name)
  loop
    select id into from_id from public.spaces
     where user_id = owner_id and legacy_id = pair.legacy;
    select id into to_id from public.spaces
     where user_id = owner_id and name = pair.name and legacy_id is distinct from pair.legacy
     order by sort_order, created_at limit 1;

    if from_id is not null and to_id is not null then
      update public.app_events set space_id = to_id
       where user_id = owner_id and space_id = from_id;
      update public.tasks set space_id = to_id
       where user_id = owner_id and space_id = from_id;
      update public.notes set space_id = to_id
       where user_id = owner_id and space_id = from_id;
      delete from public.spaces where id = from_id;
    elsif from_id is not null then
      -- 같은 이름의 커스텀 스페이스가 없으면 기본 스페이스 이름을 한국어로 바꾼다.
      update public.spaces set name = pair.name where id = from_id;
    end if;
  end loop;
end $$;

select name, legacy_id, sort_order from public.spaces order by sort_order, created_at;

-- RLS 정책이 있어도 테이블 권한(GRANT)이 없으면 쓰기가 거부될 수 있다.
-- 로그인 사용자(authenticated)에게 CRUD 권한을 주되, 행 접근은 RLS가 제한한다.
grant select, insert, update, delete
  on public.profiles, public.spaces, public.tasks, public.app_events, public.notes
  to authenticated;
