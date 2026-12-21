-- ============================================================================
-- 006_recurrence_reminders.sql — Phase 2-2 반복 일정 + 일정별 알림
-- ============================================================================
-- app_events에 두 컬럼을 추가한다.
--   recurrence       jsonb     null이면 단발 일정. 형식:
--     { "freq": "daily"|"weekly"|"monthly", "interval": 1,
--       "byWeekday": [0-6] (weekly일 때, 0=일요일),
--       "until": "YYYY-MM-DD"|null, "count": number|null,
--       "exceptions": ["YYYY-MM-DD", ...] }
--     exceptions는 "이 일정만 삭제/수정/완료"로 분리된 날짜다.
--     occurrence는 DB 행을 만들지 않고 클라이언트/서버가 마스터 행에서 펼친다.
--   reminder_minutes integer[] 시작 몇 분 전에 알릴지. 기본 '{}' (알림 없음).
--     예: {0,10} = 정시 + 10분 전, {1440} = 1일 전.
--
-- 실행 순서 주의:
--   이 SQL을 먼저 실행한 뒤 새 코드를 배포하는 것이 원칙이다.
--   프론트엔드는 컬럼이 없으면 옛 select로 폴백해 앱이 깨지지는 않지만
--   반복·알림 저장이 동작하지 않고, AI API(/api/ai/*)는 새 컬럼을 select하므로
--   SQL 실행 전 배포하면 일정 조회가 502로 실패한다.
--
-- 실행: Supabase SQL Editor에서 이 파일 전체를 한 번 실행한다.
-- 재실행해도 안전하다 (add column if not exists).
-- 기존 행은 recurrence=null, reminder_minutes='{}'가 되어 동작이 바뀌지 않는다.
-- RLS 정책과 테이블 단위 grant(003)는 새 컬럼에도 그대로 적용된다.
-- ============================================================================

begin;

alter table public.app_events
  add column if not exists recurrence jsonb;

alter table public.app_events
  add column if not exists reminder_minutes integer[] not null default '{}';

comment on column public.app_events.recurrence is
  '반복 규칙 JSON. null이면 단발. {freq,interval,byWeekday,until,count,exceptions}';
comment on column public.app_events.reminder_minutes is
  '시작 몇 분 전 알림인지의 배열. 빈 배열이면 알림 없음';

-- 반복 마스터만 빠르게 찾기 위한 부분 인덱스 (AI API 브리핑 조회용)
create index if not exists app_events_recurrence_idx
  on public.app_events (user_id)
  where recurrence is not null;

commit;
