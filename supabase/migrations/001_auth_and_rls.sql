-- ============================================================================
-- 001_auth_and_rls.sql — Phase 1 데이터 모델 정규화 + 사용자별 RLS
-- ============================================================================
-- 상태: 아직 적용하지 않음 (준비 파일). 적용 순서를 반드시 지킬 것.
--
-- 배경
--   현재 앱은 events(날짜/시간 문자열 분리)와 settings(key-value JSON 덩어리)
--   테이블을 anon 키 + "allow all" RLS 정책으로 사용한다.
--   이 파일은 로드맵 Phase 1 데이터 모델(profiles/spaces/tasks/events/
--   oauth_tokens)로 전환하기 위한 스키마다.
--
-- 이름 충돌 처리
--   기존 events 테이블이 이미 있으므로 새 일정 테이블은 app_events로 만든다.
--   전환이 끝나고 기존 테이블을 legacy로 보관한 뒤 원하면 events로 rename할
--   수 있다(3단계 주석 참고). 프론트엔드 전환 코드도 app_events를 기준으로
--   작성하는 것을 전제로 한다.
--
-- 단계 구분
--   [1단계] 새 테이블 생성 + RLS 정책   → 지금 실행해도 기존 앱이 깨지지 않음
--   [2단계] 기존 데이터 이관            → 주석 처리됨. 인증 붙인 뒤 수동 실행
--   [3단계] 기존 테이블 잠금/정리       → 주석 처리됨. 실행하면 기존 앱이 깨짐.
--                                          프론트엔드 전환 배포 후에만 실행
--
-- 사전 조건 (2단계 전에 대시보드에서)
--   1. Supabase Auth 활성화 (이메일 또는 Google 로그인)
--   2. 본인 계정으로 한 번 로그인해 auth.users 행과 본인 user_id 확인
--   3. Netlify에 SUPABASE_SERVICE_ROLE_KEY 환경변수 추가 (oauth_tokens 접근용.
--      이 키는 서버 전용이며 프론트엔드/코드에 절대 넣지 않는다)
-- ============================================================================


-- ============================================================================
-- [1단계] 새 테이블 생성 + RLS (기존 앱에 영향 없음)
-- ============================================================================

-- updated_at 자동 갱신 트리거 함수
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- 사용자 프로필 ---------------------------------------------------------------
create table if not exists public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  timezone   text not null default 'Asia/Seoul',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 스페이스 (업무/개인/학습/휴식 등) -------------------------------------------
create table if not exists public.spaces (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  name         text not null,
  color        text not null default '#7aa2d4',
  -- 자동 배치(Phase 3)용 규칙
  allowed_days int[],              -- 배치 가능한 요일 (0=일 ... 6=토), null이면 전체
  day_start    time,               -- 배치 가능한 시작 시각
  day_end      time,               -- 배치 가능한 종료 시각
  sort_order   int not null default 0,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  check (day_start is null or day_end is null or day_start < day_end)
);

-- 할 일 (Inbox 항목 + 시간 배정된 작업) ---------------------------------------
create table if not exists public.tasks (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade,
  space_id          uuid references public.spaces (id) on delete set null,
  title             text not null,
  note              text,
  status            text not null default 'inbox'
                      check (status in ('inbox', 'scheduled', 'done', 'dropped')),
  priority          text not null default 'mid'
                      check (priority in ('high', 'mid', 'low')),
  estimated_minutes int check (estimated_minutes is null or estimated_minutes > 0),
  actual_minutes    int check (actual_minutes is null or actual_minutes >= 0),
  deadline          timestamptz,
  earliest_at       timestamptz,
  energy            text check (energy is null or energy in ('focus', 'normal', 'light')),
  scheduled_start   timestamptz,
  scheduled_end     timestamptz,
  completed_at      timestamptz,
  postponed_count   int not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (scheduled_start is null or scheduled_end is null
         or scheduled_start < scheduled_end)
);

-- 일정 (고정 일정 + 외부 캘린더 동기화 메타) ----------------------------------
-- 기존 events와 이름이 겹쳐 app_events로 만든다.
create table if not exists public.app_events (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  space_id         uuid references public.spaces (id) on delete set null,
  title            text not null,
  location         text,
  note             text,
  starts_at        timestamptz not null,
  ends_at          timestamptz not null,
  all_day          boolean not null default false,
  timezone         text not null default 'Asia/Seoul',
  recurrence_rule  text,           -- RRULE (Phase 2)
  reminder_minutes int[],          -- 예: {1440, 60, 10} (Phase 2)
  source           text not null default 'local'
                     check (source in ('local', 'gcal', 'icloud')),
  source_id        text,           -- 외부 캘린더 이벤트 ID
  completed        boolean not null default false,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (starts_at <= ends_at),
  unique (user_id, source, source_id)
);

-- OAuth 토큰 (서버 전용) -------------------------------------------------------
-- RLS를 켜고 정책을 하나도 만들지 않아 anon/authenticated 접근을 전면 차단한다.
-- service role 키(서버 환경변수)로만 접근할 수 있다.
create table if not exists public.oauth_tokens (
  user_id       uuid not null references auth.users (id) on delete cascade,
  provider      text not null,     -- 'google' 등
  access_token  text,
  refresh_token text,
  expires_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  primary key (user_id, provider)
);

-- 인덱스 -----------------------------------------------------------------------
create index if not exists spaces_user_idx       on public.spaces (user_id, sort_order);
create index if not exists tasks_user_status_idx on public.tasks (user_id, status);
create index if not exists tasks_user_deadline_idx on public.tasks (user_id, deadline);
create index if not exists app_events_user_start_idx on public.app_events (user_id, starts_at);

-- updated_at 트리거 ------------------------------------------------------------
drop trigger if exists profiles_set_updated_at on public.profiles;
create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists spaces_set_updated_at on public.spaces;
create trigger spaces_set_updated_at
  before update on public.spaces
  for each row execute function public.set_updated_at();

drop trigger if exists tasks_set_updated_at on public.tasks;
create trigger tasks_set_updated_at
  before update on public.tasks
  for each row execute function public.set_updated_at();

drop trigger if exists app_events_set_updated_at on public.app_events;
create trigger app_events_set_updated_at
  before update on public.app_events
  for each row execute function public.set_updated_at();

drop trigger if exists oauth_tokens_set_updated_at on public.oauth_tokens;
create trigger oauth_tokens_set_updated_at
  before update on public.oauth_tokens
  for each row execute function public.set_updated_at();

-- RLS 활성화 -------------------------------------------------------------------
alter table public.profiles     enable row level security;
alter table public.spaces       enable row level security;
alter table public.tasks        enable row level security;
alter table public.app_events   enable row level security;
alter table public.oauth_tokens enable row level security;
-- oauth_tokens는 정책을 만들지 않는다 = anon/authenticated 전면 차단.
-- 추가로 권한 자체도 회수해 이중으로 막는다.
revoke all on public.oauth_tokens from anon, authenticated;

-- RLS 정책: 본인 행만 접근 ------------------------------------------------------
-- profiles는 id 자체가 사용자 ID다.
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid() = id);
drop policy if exists "profiles_insert_own" on public.profiles;
create policy "profiles_insert_own" on public.profiles
  for insert with check (auth.uid() = id);
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);
drop policy if exists "profiles_delete_own" on public.profiles;
create policy "profiles_delete_own" on public.profiles
  for delete using (auth.uid() = id);

-- spaces / tasks / app_events는 user_id 기준. 같은 패턴을 반복한다.
drop policy if exists "spaces_select_own" on public.spaces;
create policy "spaces_select_own" on public.spaces
  for select using (auth.uid() = user_id);
drop policy if exists "spaces_insert_own" on public.spaces;
create policy "spaces_insert_own" on public.spaces
  for insert with check (auth.uid() = user_id);
drop policy if exists "spaces_update_own" on public.spaces;
create policy "spaces_update_own" on public.spaces
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "spaces_delete_own" on public.spaces;
create policy "spaces_delete_own" on public.spaces
  for delete using (auth.uid() = user_id);

drop policy if exists "tasks_select_own" on public.tasks;
create policy "tasks_select_own" on public.tasks
  for select using (auth.uid() = user_id);
drop policy if exists "tasks_insert_own" on public.tasks;
create policy "tasks_insert_own" on public.tasks
  for insert with check (auth.uid() = user_id);
drop policy if exists "tasks_update_own" on public.tasks;
create policy "tasks_update_own" on public.tasks
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "tasks_delete_own" on public.tasks;
create policy "tasks_delete_own" on public.tasks
  for delete using (auth.uid() = user_id);

drop policy if exists "app_events_select_own" on public.app_events;
create policy "app_events_select_own" on public.app_events
  for select using (auth.uid() = user_id);
drop policy if exists "app_events_insert_own" on public.app_events;
create policy "app_events_insert_own" on public.app_events
  for insert with check (auth.uid() = user_id);
drop policy if exists "app_events_update_own" on public.app_events;
create policy "app_events_update_own" on public.app_events
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "app_events_delete_own" on public.app_events;
create policy "app_events_delete_own" on public.app_events
  for delete using (auth.uid() = user_id);


-- ============================================================================
-- [2단계] 기존 데이터 이관 — 주석 처리됨. 인증 적용 후 수동 실행
-- ============================================================================
-- 주의:
--   * 아래 :owner_id 자리에는 본인 auth.users.id(uuid)를 넣는다.
--   * 실행 전에 기존 events/settings를 백업(테이블 복사 또는 CSV 내보내기)한다.
--   * settings의 JSON 구조(app_spaces/app_inbox/app_notes/app_event_meta/
--     app_completed)는 앱 버전에 따라 다를 수 있어, 이관 스크립트는 실제
--     데이터를 확인한 뒤 확정한다. 아래는 방향을 보여주는 예시다.
--   * 기존 events.id는 text라 새 uuid PK와 다르다. 외부 참조(완료 맵 등)는
--     이관 시점에 함께 변환해야 하며, 변환표가 필요하면 임시 테이블에 남긴다.
--   * 시간 변환: 기존 date/time 문자열은 Asia/Seoul 기준이다.
--     종일 일정(time null)은 해당 날짜 00:00 KST ~ 종료일 다음 날 00:00 KST로,
--     시간 일정은 date+time ~ (end_date 또는 date)+end_time으로 변환한다.
--     end_time이 시작보다 이르면 자정을 넘긴 일정으로 보고 하루를 더한다.
--
-- insert into public.profiles (id) values (':owner_id')
-- on conflict (id) do nothing;
--
-- -- 기존 events → app_events (시간 일정 예시)
-- insert into public.app_events
--   (user_id, title, location, note, starts_at, ends_at, all_day, completed, created_at)
-- select
--   ':owner_id',
--   title, location, note,
--   (date || ' ' || coalesce(time, '00:00'))::timestamp
--     at time zone 'Asia/Seoul',
--   case
--     when time is null then
--       ((coalesce(end_date, date)::date + 1)::timestamp at time zone 'Asia/Seoul')
--     else
--       ((coalesce(end_date, date) || ' ' || coalesce(end_time, time))::timestamp
--         at time zone 'Asia/Seoul')
--   end,
--   time is null,
--   coalesce(completed, false),
--   coalesce(created_at, now())
-- from public.events;
--
-- -- settings JSON 이관 방향
-- --   app_spaces    → spaces (기존 text id와 새 uuid 매핑표 필요)
-- --   app_inbox     → tasks (status='inbox')
-- --   app_notes     → 별도 notes 테이블이 생기기 전까지 보류 또는 tasks로 이관
-- --   app_event_meta→ app_events.space_id / completed에 반영
-- --   app_completed → app_events.completed에 반영
-- --   google_tokens → oauth_tokens (서버에서 service role로 이관. SQL로 평문
-- --                    토큰을 복사하는 대신 재로그인으로 새로 발급받는 편이 안전)
-- --   google_oauth  → 이관하지 않는다. secret은 환경변수로 이미 교체됨. 행 삭제


-- ============================================================================
-- [3단계] 기존 테이블 잠금/정리 — 주석 처리됨. 실행하면 기존 앱이 깨진다
-- ============================================================================
-- 프론트엔드가 새 스키마 + 로그인으로 전환 배포된 뒤에만 실행한다.
--
-- -- 기존 allow all 정책 제거 (정책 이름이 다르면 대시보드에서 확인)
-- drop policy if exists "allow all" on public.events;
-- drop policy if exists "allow all" on public.settings;
--
-- -- 기존 테이블은 바로 지우지 말고 legacy로 보관해 롤백 여지를 남긴다.
-- alter table public.events   rename to legacy_events;
-- alter table public.settings rename to legacy_settings;
-- revoke all on public.legacy_events, public.legacy_settings
--   from anon, authenticated;
--
-- -- (선택) app_events를 events로 되돌리고 싶으면 프론트엔드 참조를 함께 바꿀 것.
-- -- alter table public.app_events rename to events;
