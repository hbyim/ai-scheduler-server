-- ============================================================================
-- 004_lock_legacy.sql — 기존 events/settings 잠금 및 legacy 보관
-- ============================================================================
-- 실행 전제 (순서 중요):
--   1. Netlify에 SUPABASE_SERVICE_ROLE_KEY를 먼저 설정했다.
--   2. gcal.js가 oauth_tokens를 쓰는 버전이 배포됐다.
--   3. 앱에서 Google 캘린더를 다시 로그인해 oauth_tokens에 새 토큰이
--      저장됐고, 일정 조회가 정상임을 확인했다.
-- 위가 끝나기 전에 실행하면 Google 연동이 끊긴다.
--
-- 하는 일:
--   - settings의 google_oauth / google_tokens 행 삭제 (옛 secret·토큰 제거)
--   - events/settings의 모든 RLS 정책 제거 (allow all 포함)
--   - anon/authenticated/public 권한 회수
--   - legacy_events / legacy_settings로 rename해 롤백 여지 보관
--
-- 재실행 안전성:
--   - 이미 rename된 상태(events/settings 없음)에서는 아무것도 하지 않는다.
--   - legacy 테이블이 이미 있는데 원본도 남아 있으면, 데이터가 섞이는 것을
--     막기 위해 예외로 중단한다. 이 경우 수동으로 확인 후 정리할 것.
--
-- 롤백:
--   alter table public.legacy_events rename to events;
--   alter table public.legacy_settings rename to settings;
--   -- 단, 삭제한 google_oauth/google_tokens 행은 복원되지 않는다.
--   -- Google 연동은 재로그인으로 새 토큰을 발급받으면 된다.
-- ============================================================================

do $$
declare
  tbl text;
  pol record;
begin
  foreach tbl in array array['events', 'settings'] loop
    if to_regclass('public.' || tbl) is null then
      continue; -- 이미 rename됐거나 없는 테이블: 재실행 시 건너뜀
    end if;
    if to_regclass('public.legacy_' || tbl) is not null then
      raise exception 'public.legacy_% 테이블이 이미 있는데 public.%도 남아 있습니다. 수동 확인이 필요합니다.', tbl, tbl;
    end if;

    -- 옛 OAuth 설정/토큰 행 삭제 (settings에만 해당)
    if tbl = 'settings' then
      delete from public.settings where key in ('google_oauth', 'google_tokens');
    end if;

    -- 모든 RLS 정책 제거 (allow all 포함)
    for pol in
      select policyname from pg_policies
      where schemaname = 'public' and tablename = tbl
    loop
      execute format('drop policy %I on public.%I', pol.policyname, tbl);
    end loop;

    -- RLS 활성화 유지 + 클라이언트 권한 회수 (service role만 접근 가능)
    execute format('alter table public.%I enable row level security', tbl);
    execute format('revoke all on public.%I from anon, authenticated, public', tbl);

    execute format('alter table public.%I rename to legacy_%I', tbl, tbl);
  end loop;
end $$;

-- 확인: legacy 테이블이 있고 정책이 없는지 본다.
select tablename
from pg_tables
where schemaname = 'public'
  and tablename in ('events', 'settings', 'legacy_events', 'legacy_settings')
order by tablename;

select tablename, policyname
from pg_policies
where schemaname = 'public'
  and tablename in ('legacy_events', 'legacy_settings');
