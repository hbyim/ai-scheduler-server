-- ============================================================================
-- 005_api_tokens.sql — AI 연동용 개인 액세스 토큰
-- ============================================================================
-- Muse·Claude 등 AI 클라이언트가 일정 API(/api/ai/*)와 MCP(/api/mcp)를
-- 호출할 때 쓰는 토큰을 보관한다.
--
-- 보안 원칙
--   * 토큰 원문은 저장하지 않는다. 프론트엔드가 발급 시점에 원문을 한 번만
--     보여주고, DB에는 SHA-256 해시(token_hash)만 저장한다.
--   * token_hash 열은 authenticated 역할에 SELECT 권한을 주지 않아
--     클라이언트가 해시를 읽을 수 없다. INSERT만 가능하다.
--   * 서버(Netlify 함수)는 service role 키로 해시를 조회해 인증한다.
--   * 폐기는 revoked_at을 채우는 방식이며, 행은 감사 기록으로 남긴다.
--
-- 실행: Supabase SQL Editor에서 이 파일 전체를 한 번 실행한다.
-- 재실행해도 안전하다 (if not exists / drop policy if exists).
-- ============================================================================

begin;

create table if not exists public.api_tokens (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  name         text not null,
  token_hash   text not null unique,
  scopes       text[] not null default '{read,write}',
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at   timestamptz,
  check (char_length(name) between 1 and 100),
  check (scopes <@ array['read', 'write']::text[])
);

create index if not exists api_tokens_user_idx
  on public.api_tokens (user_id, created_at desc);

alter table public.api_tokens enable row level security;

-- RLS: 본인 행만. 삭제 정책은 만들지 않는다 (폐기는 revoked_at 업데이트).
drop policy if exists "api_tokens_select_own" on public.api_tokens;
create policy "api_tokens_select_own" on public.api_tokens
  for select using (auth.uid() = user_id);
drop policy if exists "api_tokens_insert_own" on public.api_tokens;
create policy "api_tokens_insert_own" on public.api_tokens
  for insert with check (auth.uid() = user_id);
drop policy if exists "api_tokens_update_own" on public.api_tokens;
create policy "api_tokens_update_own" on public.api_tokens
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- 열 단위 권한: token_hash는 INSERT만 허용하고 SELECT는 주지 않는다.
-- 목록 조회는 id/name/scopes/created_at/last_used_at/revoked_at 열만 가능하다.
revoke all on public.api_tokens from anon, authenticated;
grant select (id, user_id, name, scopes, created_at, last_used_at, revoked_at)
  on public.api_tokens to authenticated;
grant insert (id, user_id, name, token_hash, scopes)
  on public.api_tokens to authenticated;
grant update (name, revoked_at)
  on public.api_tokens to authenticated;

commit;
