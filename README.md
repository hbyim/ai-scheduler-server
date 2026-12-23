# AI 일정관리 앱 — 배포 가이드

## 전체 흐름 (Netlify 단일 경로)

Phase 1 구조 통일부터 배포 경로는 **Netlify 하나**로 통일됐다.

```
[브라우저 PWA (static/)]
   ├─ Supabase REST 직접 호출 (일정·설정 데이터)
   ├─ /.netlify/functions/config  → Supabase 연결 정보 (/api/config)
   ├─ /.netlify/functions/gcal    → Google Calendar 프록시 (/api/gcal/*, /api/auth/*)
   └─ /.netlify/functions/icloud  → iCloud CalDAV 프록시 (/api/icloud/*)
[Supabase PostgreSQL DB]
```

- GitHub `main`에 푸시하고 커밋 메시지에 `[deploy]`가 있으면 Netlify가 재배포한다.
- 서버가 재시작되어도 일정 데이터는 Supabase DB에 보관된다.

### 레거시 경로 (유지보수 중단)

아래 경로는 더 이상 사용하지 않으며, 파일 삭제는 다음 단계에서 진행한다.
새 기능·보안 수정은 Netlify JS 함수에만 반영한다.

| 경로 | 상태 |
|---|---|
| `app.py` + `render.yaml` (Render Flask) | DEPRECATED |
| 루트 `index.html` (GitHub Pages 로더) | DEPRECATED |
| `netlify/functions/api.py` (Python 함수) | 폐기. `/api/*` catch-all 리다이렉트 제거됨 |

---

## 1단계 — Supabase 데이터베이스 설정 (5분)

### 1-1. 프로젝트 생성
1. [supabase.com](https://supabase.com) → **Start your project** (GitHub 계정으로 로그인 가능)
2. **New project** 클릭
3. Project name: `ai-scheduler`, 비밀번호 설정, 리전: `Northeast Asia (Seoul)` 선택
4. **Create new project** → 약 1분 대기

### 1-2. 테이블 생성 (현재 앱 기준)

현재 앱은 `events`와 `settings` 테이블을 사용한다. 새 데이터 모델
(profiles/spaces/tasks/app_events/oauth_tokens)과 사용자별 RLS로의 전환은
`supabase/migrations/001_auth_and_rls.sql`에 준비되어 있으나 **아직 적용 전**이다.
적용 전에는 아래 기존 스키마를 그대로 사용한다.

```sql
create table events (
  id        text primary key,
  title     text not null,
  date      text not null,
  time      text,
  end_time  text,
  end_date  text,      -- 기간 일정의 마지막 날 (예: 2026-12-13), 하루 일정이면 null
  location  text,
  note      text,
  priority  text default 'mid',
  completed boolean default false,
  created_at timestamptz default now()
);

create table settings (
  key   text primary key,
  value text
);
```

> ⚠️ 예전 가이드의 `allow all` RLS 정책은 보안 문제가 있어 더 이상 권장하지 않는다.
> 현재 앱은 인증 전환(Phase 1 후반) 전까지 기존 정책으로 동작하므로,
> 정책을 바꾸기 전에 마이그레이션 파일의 단계 구분을 반드시 확인할 것.
> 정책을 먼저 조이면 앱이 즉시 멈춘다.

이미 테이블이 있다면 완료 여부 컬럼과 기간(종료 날짜) 컬럼만 추가한다.

```sql
alter table events add column if not exists completed boolean default false;
alter table events add column if not exists end_date text;
```

> `end_date` 컬럼이 없어도 기간 일정은 동작한다. 이 경우 앱이 종료 날짜를
> `settings` 테이블의 일정 메타데이터(`app_event_meta`)에 대신 저장한다.

### 1-3. API 키 확인
1. 좌측 메뉴 **Project Settings** → **API** 클릭
2. 아래 두 값을 복사해 둔다:
   - **Project URL**: `https://xxxxxxxxxxxx.supabase.co`
   - **anon public** 키 (긴 문자열)

---

## 2단계 — Netlify 환경변수 설정

Netlify 대시보드 → 사이트 → **Site configuration → Environment variables**에
아래 값을 설정한 뒤 재배포한다. 비밀값은 코드나 DB에 넣지 않는다.

| Key | 설명 |
|-----|------|
| `SUPABASE_URL` | Supabase Project URL. `/api/config`가 프론트엔드에 전달 |
| `SUPABASE_KEY` | Supabase anon public 키. `/api/config`가 프론트엔드에 전달 |
| `ICLOUD_PROXY_TOKEN` | 앱 연동 토큰. iCloud 프록시와 Google 프록시 인증에 공통 사용 |
| `APP_PROXY_TOKEN` | (선택) Google 프록시 전용 토큰. 설정하면 앱에 입력한 토큰과 값이 같아야 함. 보통은 설정하지 않고 `ICLOUD_PROXY_TOKEN` 재사용 |
| `GOOGLE_CLIENT_ID` | Google OAuth 클라이언트 ID |
| `GOOGLE_CLIENT_SECRET` | **필수.** Google OAuth 클라이언트 보안 비밀번호. 환경변수로만 설정 |
| `GOOGLE_REDIRECT_URI` | (선택) 기본값 `https://yimschedulers.netlify.app/.netlify/functions/gcal/callback` |
| `ICLOUD_EMAIL` | iCloud 연동 시 Apple 계정 이메일 |
| `ICLOUD_APP_PASSWORD` | iCloud 앱 전용 암호 (기본 암호 아님) |
| `ICLOUD_CALENDAR_NAME` | (선택) 사용할 iCloud 캘린더 이름 |

주의 사항:

- 프론트엔드는 설정 화면의 연동 토큰(iCloud 토큰 입력칸에 저장한 값)을
  Google 프록시에도 `X-App-Token` 헤더로 보낸다. 따라서 보통은
  `ICLOUD_PROXY_TOKEN` 하나만 설정해 재사용하는 것을 권장한다.
- 클라이언트 보안 비밀번호(secret)는 앱 설정 화면에서 입력받지 않고,
  DB(`settings` 테이블)에도 저장하지 않는다.
- `GOOGLE_CLIENT_SECRET`이 없으면 Google 연동이 끊긴다. 배포 전에 먼저 설정할 것.
- `SUPABASE_URL`/`SUPABASE_KEY`가 없으면 `/api/config`는 503을 반환하고,
  프론트엔드는 localStorage/하드코딩 폴백으로 동작을 이어간다.
  환경변수를 설정한 뒤에는 하드코딩 폴백 제거가 다음 단계다.
- 토큰 환경변수가 없으면 Google/iCloud 프록시는 503을, 토큰이 틀리면 401을 반환한다.

Google 연동 상세 설정은 [GOOGLE_SETUP.md](GOOGLE_SETUP.md),
iCloud 연동은 [ICLOUD_SETUP.md](ICLOUD_SETUP.md) 참고.

---

## 3단계 — 배포

1. GitHub `main` 브랜치에 푸시한다. **마지막 커밋 메시지에 `[deploy]`가 있을 때만**
   프로덕션 빌드가 돈다. 없으면 Netlify가 빌드를 건너뛴다
   (`scripts/netlify-ignore.sh`, 무료 플랜 크레딧 절약용).
   - 작업 중 커밋은 그냥 푸시하고, 모아서 배포할 때 `[deploy]`를 붙인 커밋을 올린다.
   - PR의 Deploy Preview는 크레딧이 들지 않으므로 항상 빌드된다. 미리보기로 먼저 확인한다.
   - Netlify Build hook으로 실행한 빌드는 이 규칙과 상관없이 돈다.
2. Netlify가 `static/`을 publish하고 `netlify/functions/`의 JS 함수를 배포한다.
3. 배포 후 확인:
   - 사이트 접속, 일정 추가 후 새로고침해도 유지되는지
   - `GET /api/config`가 200으로 연결 정보를 반환하는지
   - 토큰 없이 Google/iCloud API 호출 시 401이 반환되는지

Supabase 대시보드의 **Table Editor → events**에서 저장된 데이터를 직접 확인할 수도 있다.

---

## 로컬 테스트

```bash
node --test tests/*.test.js
```

프론트엔드는 정적 파일이라 로컬 서버로 `static/`을 열면 되지만,
`/api/config`와 프록시 함수는 Netlify 환경(또는 `netlify dev`)에서만 동작한다.

---

## AI 연동 (Muse·Claude 일정 접근)

AI 클라이언트가 개인 액세스 토큰으로 일정을 조회하고, 일정 추가·수정·삭제와
Inbox 할 일 추가·완료를 할 수 있다. 아침 브리핑용 묶음 조회도 제공한다.

### 준비

1. Supabase SQL Editor에서 `supabase/migrations/005_api_tokens.sql`을 실행한다.
2. 앱 설정 화면의 **AI 연동 토큰** 섹션에서 토큰을 발급한다.
   토큰 원문은 발급 직후 한 번만 표시되며, DB에는 SHA-256 해시만 저장된다.
   클라이언트마다 토큰을 따로 발급하면 개별 폐기가 쉽다.
3. 토큰은 `Authorization: Bearer <토큰>` 헤더로만 전달한다.
   URL 쿼리나 코드 저장소에 넣지 않는다.

### REST API (`/api/ai/*`)

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/api/ai/briefing?date=YYYY-MM-DD` | 해당 날짜(Asia/Seoul) 일정 + 미완료 Inbox + Notes + 스페이스 |
| GET | `/api/ai/events?from&to&q` | 기간/검색 조회 (Google·iCloud 일정 포함, `source` 표시) |
| POST | `/api/ai/events` | 일정 생성 (`title`, `date` 필수; `time` 없으면 종일) |
| PATCH | `/api/ai/events/:id` | 일정 부분 수정 (`completed` 포함) |
| DELETE | `/api/ai/events/:id` | 일정 삭제 |
| GET | `/api/ai/tasks?status=inbox` | Inbox 할 일 조회 |
| POST | `/api/ai/tasks` | 할 일 추가 |
| PATCH | `/api/ai/tasks/:id` | 할 일 수정/완료 (`completed: true`) |

시간은 `date`/`time`/`endTime`/`endDate` 형식(Asia/Seoul)으로 주고받는다.
스페이스는 `spaceName`(예: 개인) 또는 `spaceId`로 지정한다.
Google/iCloud 캘린더 일정은 조회만 가능하고 수정·삭제는 403으로 막힌다.

```bash
curl -H "Authorization: Bearer $AI_SCHEDULER_TOKEN" \
  "https://yimschedulers.netlify.app/api/ai/briefing"
```

### MCP 서버 (`/api/mcp`)

Claude 등 MCP 클라이언트에서 Streamable HTTP MCP 서버로 연결한다.

- URL: `https://yimschedulers.netlify.app/api/mcp`
- 헤더: `Authorization: Bearer <토큰>`
- 도구: `get_briefing`, `list_events`, `create_event`, `update_event`,
  `delete_event`(삭제 전 사용자 확인 필요), `list_tasks`, `create_task`,
  `complete_task`

Muse 커넥터로 연결할 때도 같은 URL과 헤더를 사용한다. 토큰 값은
커넥터의 비밀 저장소에만 넣고 채팅이나 문서에 적지 않는다.

### 보안 주의

- 토큰은 읽기+쓰기 권한을 모두 가지므로 비밀번호처럼 취급한다.
- 유출이 의심되면 앱 설정 화면에서 즉시 폐기하고 새로 발급한다.
- 토큰 원문은 서버 로그·응답에 남지 않으며, DB에는 해시만 있다.
