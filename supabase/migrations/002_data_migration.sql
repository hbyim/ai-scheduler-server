-- ============================================================================
-- 002_data_migration.sql — Phase 1-3 데이터 이관
-- ============================================================================
-- 전제: 001_auth_and_rls.sql [1단계] 실행 완료
--       (profiles/spaces/tasks/app_events/oauth_tokens + RLS 존재),
--       본인 계정으로 한 번 로그인해 auth.users 행이 존재함.
--
-- 하는 일
--   1. notes 테이블 추가 (앱 Notes 기능용) + RLS 본인 정책
--   2. spaces/tasks/app_events/notes에 legacy_id 컬럼 + 멱등성 unique 인덱스,
--      app_events에 priority 컬럼 추가
--   3. 기존 events/settings 데이터를 새 테이블로 이관 (owner 계정 소유로)
--
-- 하지 않는 일
--   * 기존 events/settings 테이블은 건드리지 않는다 (롤백 여지 유지).
--     잠금/rename은 프론트엔드 전환 배포 후 3단계에서 한다.
--   * settings의 google_tokens/google_oauth는 이관하지 않는다.
--     Google 토큰은 재로그인으로 새로 발급받는 편이 안전하다.
--
-- 멱등성: (user_id, legacy_id) unique 부분 인덱스 + ON CONFLICT DO NOTHING.
--   재실행해도 중복 행이 생기지 않고, 이미 이관된 행은 덮어쓰지 않는다.
--   (전환 배포 후 새 앱에서 수정한 내용이 재실행으로 되돌아가지 않음)
--
-- 실행 순서: 이 SQL 실행 → 프론트엔드 전환 배포. 순서를 바꾸면
--   새 프론트엔드가 빈 테이블을 보게 된다.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- 1. notes 테이블
-- ----------------------------------------------------------------------------
create table if not exists public.notes (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  space_id   uuid references public.spaces (id) on delete set null,
  title      text not null,
  body       text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists notes_user_idx on public.notes (user_id, created_at desc);

-- updated_at 트리거 함수 (001에서 만들었지만 단독 실행 대비 재정의)
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists notes_set_updated_at on public.notes;
create trigger notes_set_updated_at
  before update on public.notes
  for each row execute function public.set_updated_at();

alter table public.notes enable row level security;

drop policy if exists "notes_select_own" on public.notes;
create policy "notes_select_own" on public.notes
  for select using (auth.uid() = user_id);
drop policy if exists "notes_insert_own" on public.notes;
create policy "notes_insert_own" on public.notes
  for insert with check (auth.uid() = user_id);
drop policy if exists "notes_update_own" on public.notes;
create policy "notes_update_own" on public.notes
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "notes_delete_own" on public.notes;
create policy "notes_delete_own" on public.notes
  for delete using (auth.uid() = user_id);

-- ----------------------------------------------------------------------------
-- 2. legacy_id / priority 컬럼 + 멱등성 인덱스
-- ----------------------------------------------------------------------------
alter table public.spaces     add column if not exists legacy_id text;
alter table public.tasks      add column if not exists legacy_id text;
alter table public.app_events add column if not exists legacy_id text;
alter table public.notes      add column if not exists legacy_id text;

alter table public.app_events
  add column if not exists priority text not null default 'mid'
  check (priority in ('high', 'mid', 'low'));

create unique index if not exists spaces_user_legacy_uidx
  on public.spaces (user_id, legacy_id) where legacy_id is not null;
create unique index if not exists tasks_user_legacy_uidx
  on public.tasks (user_id, legacy_id) where legacy_id is not null;
create unique index if not exists app_events_user_legacy_uidx
  on public.app_events (user_id, legacy_id) where legacy_id is not null;
create unique index if not exists notes_user_legacy_uidx
  on public.notes (user_id, legacy_id) where legacy_id is not null;

-- ----------------------------------------------------------------------------
-- 3. 데이터 이관
-- ----------------------------------------------------------------------------
do $$
declare
  owner_id uuid;
  spaces_json jsonb;
  inbox_json jsonb;
  notes_json jsonb;
  meta_json jsonb;
  completed_json jsonb;
begin
  select id into owner_id
  from auth.users
  where email = 'yim.hongbin@gmail.com';

  if owner_id is null then
    raise exception 'auth.users에 yim.hongbin@gmail.com 계정이 없습니다. 앱에서 먼저 Google 로그인하세요.';
  end if;

  -- settings.value는 text/jsonb 어느 쪽이어도 ::text::jsonb로 읽힌다.
  select value::text::jsonb into spaces_json    from public.settings where key = 'app_spaces';
  select value::text::jsonb into inbox_json     from public.settings where key = 'app_inbox';
  select value::text::jsonb into notes_json     from public.settings where key = 'app_notes';
  select value::text::jsonb into meta_json      from public.settings where key = 'app_event_meta';
  select value::text::jsonb into completed_json from public.settings where key = 'app_completed';

  spaces_json    := coalesce(spaces_json, '{}'::jsonb);
  inbox_json     := coalesce(inbox_json, '{}'::jsonb);
  notes_json     := coalesce(notes_json, '{}'::jsonb);
  meta_json      := coalesce(meta_json, '{}'::jsonb);
  completed_json := coalesce(completed_json, '{}'::jsonb);

  -- 프로필 ---------------------------------------------------------------
  insert into public.profiles (id)
  values (owner_id)
  on conflict (id) do nothing;

  -- 스페이스: app_spaces items -------------------------------------------
  insert into public.spaces (user_id, legacy_id, name, color, sort_order)
  select
    owner_id,
    item ->> 'id',
    coalesce(nullif(item ->> 'name', ''), '스페이스'),
    coalesce(nullif(item ->> 'color', ''), '#7aa2d4'),
    (ord - 1)::int
  from jsonb_array_elements(coalesce(spaces_json -> 'items', '[]'::jsonb))
       with ordinality as t(item, ord)
  where nullif(item ->> 'id', '') is not null
  on conflict (user_id, legacy_id) where legacy_id is not null do nothing;

  -- 스페이스: 기본 스페이스 중 meta가 참조하지만 items에 없는 것 ----------
  -- (work/personal. study/rest는 참조가 없어 만들지 않는다.
  --  삭제된 스페이스는 만들지 않으므로 해당 이벤트의 space_id는 null이 된다.)
  insert into public.spaces (user_id, legacy_id, name, color, sort_order)
  values
    (owner_id, 'personal', '개인', '#7eb89a', 100),
    (owner_id, 'work',     '업무', '#7aa2d4', 101)
  on conflict (user_id, legacy_id) where legacy_id is not null do nothing;

  -- 일정: events → app_events ---------------------------------------------
  -- 기존 events에는 end_date 컬럼이 없어 기간 종료일은 meta.endDate를 쓴다.
  -- date/time 문자열은 Asia/Seoul 기준이다.
  -- 종일(time null): 시작일 00:00 KST ~ (종료일+1) 00:00 KST.
  -- 시간 일정: end_time이 없으면 시작+1시간, 종료가 시작보다 이르면 +1일
  -- (자정 넘김), 종료와 시작이 같으면 +1시간으로 본다.
  insert into public.app_events (
    user_id, legacy_id, space_id, title, location, note,
    starts_at, ends_at, all_day, timezone, priority, completed, source,
    created_at
  )
  select
    owner_id,
    e.id::text,
    sp.id,
    e.title,
    e.location,
    e.note,
    calc.starts_at,
    case
      when calc.ends_at < calc.starts_at then calc.ends_at + interval '1 day'
      when calc.ends_at = calc.starts_at then calc.ends_at + interval '1 hour'
      else calc.ends_at
    end,
    calc.all_day,
    'Asia/Seoul',
    case when e.priority in ('high', 'mid', 'low') then e.priority else 'mid' end,
    coalesce(e.completed, false)
      or coalesce((meta ->> 'completed')::boolean, false)
      or coalesce((completed_json -> 'items' -> e.id::text ->> 'completed')::boolean, false),
    'local',
    coalesce(e.created_at, now())
  from public.events e
  left join lateral (
    select meta_json -> 'items' -> e.id::text as meta
  ) m on true
  left join public.spaces sp
    on sp.user_id = owner_id
   and sp.legacy_id = m.meta ->> 'spaceId'
  cross join lateral (
    select
      nullif(trim(coalesce(e.time::text, '')), '') is null as all_day,
      ((e.date::text::date
        + coalesce(nullif(trim(coalesce(e.time::text, '')), '')::time, time '00:00'))::timestamp
        at time zone 'Asia/Seoul') as starts_at,
      case
        when nullif(trim(coalesce(e.time::text, '')), '') is null then
          ((coalesce(nullif(m.meta ->> 'endDate', '')::date, e.date::text::date) + 1)::timestamp
            at time zone 'Asia/Seoul')
        when nullif(trim(coalesce(e.end_time::text, '')), '') is null then
          ((e.date::text::date
            + nullif(trim(e.time::text), '')::time)::timestamp
            at time zone 'Asia/Seoul') + interval '1 hour'
        else
          ((coalesce(nullif(m.meta ->> 'endDate', '')::date, e.date::text::date)
            + nullif(trim(e.end_time::text), '')::time)::timestamp
            at time zone 'Asia/Seoul')
      end as ends_at
  ) calc
  on conflict (user_id, legacy_id) where legacy_id is not null do nothing;

  -- Inbox: app_inbox items → tasks -----------------------------------------
  insert into public.tasks (
    user_id, legacy_id, space_id, title, note, status, priority,
    completed_at, created_at
  )
  select
    owner_id,
    item ->> 'id',
    sp.id,
    coalesce(nullif(item ->> 'title', ''), '제목 없음'),
    nullif(item ->> 'note', ''),
    case when coalesce((item ->> 'completed')::boolean, false)
         then 'done' else 'inbox' end,
    case when item ->> 'priority' in ('high', 'mid', 'low')
         then item ->> 'priority' else 'mid' end,
    case when coalesce((item ->> 'completed')::boolean, false) then now() end,
    case when item ->> 'createdAt' ~ '^[0-9]+$'
         then to_timestamp((item ->> 'createdAt')::bigint / 1000.0)
         else now() end
  from jsonb_array_elements(coalesce(inbox_json -> 'items', '[]'::jsonb)) as item
  left join public.spaces sp
    on sp.user_id = owner_id
   and sp.legacy_id = item ->> 'spaceId'
  where nullif(item ->> 'id', '') is not null
  on conflict (user_id, legacy_id) where legacy_id is not null do nothing;

  -- Notes: app_notes items → notes ------------------------------------------
  insert into public.notes (
    user_id, legacy_id, space_id, title, body, created_at
  )
  select
    owner_id,
    item ->> 'id',
    sp.id,
    coalesce(nullif(item ->> 'title', ''), '제목 없음'),
    nullif(item ->> 'body', ''),
    case when item ->> 'createdAt' ~ '^[0-9]+$'
         then to_timestamp((item ->> 'createdAt')::bigint / 1000.0)
         else now() end
  from jsonb_array_elements(coalesce(notes_json -> 'items', '[]'::jsonb)) as item
  left join public.spaces sp
    on sp.user_id = owner_id
   and sp.legacy_id = item ->> 'spaceId'
  where nullif(item ->> 'id', '') is not null
  on conflict (user_id, legacy_id) where legacy_id is not null do nothing;
end;
$$;

commit;

-- ----------------------------------------------------------------------------
-- 건수 확인 (이관 결과 vs 기존)
-- ----------------------------------------------------------------------------
select 'legacy events' as item, count(*) as rows from public.events
union all
select 'app_events (local, owner)', count(*)
from public.app_events
where source = 'local'
  and user_id = (select id from auth.users where email = 'yim.hongbin@gmail.com')
union all
select 'app_events space_id null', count(*)
from public.app_events
where source = 'local' and space_id is null
  and user_id = (select id from auth.users where email = 'yim.hongbin@gmail.com')
union all
select 'spaces (owner)', count(*)
from public.spaces
where user_id = (select id from auth.users where email = 'yim.hongbin@gmail.com')
union all
select 'tasks (owner)', count(*)
from public.tasks
where user_id = (select id from auth.users where email = 'yim.hongbin@gmail.com')
union all
select 'notes (owner)', count(*)
from public.notes
where user_id = (select id from auth.users where email = 'yim.hongbin@gmail.com');
