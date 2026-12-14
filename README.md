# AI 일정관리 앱 — 배포 가이드

## 전체 흐름

```
[브라우저] ←→ [Render.com Flask 서버] ←→ [Supabase PostgreSQL DB]
```

서버가 재시작되어도 일정 데이터는 Supabase DB에 안전하게 보관됩니다.

---

## 1단계 — Supabase 데이터베이스 설정 (5분)

### 1-1. 프로젝트 생성
1. [supabase.com](https://supabase.com) → **Start your project** (GitHub 계정으로 로그인 가능)
2. **New project** 클릭
3. Project name: `ai-scheduler`, 비밀번호 설정, 리전: `Northeast Asia (Seoul)` 선택
4. **Create new project** → 약 1분 대기

### 1-2. 테이블 생성
1. 좌측 메뉴 **SQL Editor** 클릭
2. 아래 SQL을 복사해서 붙여넣기 후 **Run** 클릭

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

-- 누구나 읽기/쓰기 가능하도록 허용 (개인 용도)
alter table events enable row level security;
create policy "allow all" on events for all using (true) with check (true);
```

이미 테이블이 있다면 완료 여부 컬럼과 기간(종료 날짜) 컬럼만 추가합니다.

```sql
alter table events add column if not exists completed boolean default false;
alter table events add column if not exists end_date text;
```

> `end_date` 컬럼을 아직 추가하지 않았어도 기간 일정은 동작합니다. 이 경우 앱이 종료 날짜를
> `settings` 테이블의 일정 메타데이터(`app_event_meta`)에 대신 저장합니다. 컬럼을 추가하면 이후
> 저장·수정하는 일정부터 `end_date` 컬럼에 기록됩니다.

### 1-3. API 키 확인
1. 좌측 메뉴 **Project Settings** → **API** 클릭
2. 아래 두 값을 복사해 둡니다:
   - **Project URL**: `https://xxxxxxxxxxxx.supabase.co`
   - **anon public** 키: `eyJhbGci...` (긴 문자열)

---

## 2단계 — Render.com 환경변수 설정

1. Render.com 대시보드 → 서비스 클릭 → **Environment** 탭
2. **Add Environment Variable** 버튼으로 아래 2개 추가:

| Key | Value |
|-----|-------|
| `SUPABASE_URL` | `https://xxxxxxxxxxxx.supabase.co` |
| `SUPABASE_KEY` | `eyJhbGci...` (anon public 키) |

3. **Save Changes** → 자동으로 재배포 시작

---

## 3단계 — GitHub 코드 업데이트

`app.py`와 `requirements.txt`가 변경되었으므로 GitHub에 다시 올립니다.

1. GitHub 저장소에서 `app.py` 파일 클릭 → 연필(✏️) 아이콘으로 편집
2. 새 내용으로 교체 후 **Commit changes**
3. `requirements.txt`도 동일하게 업데이트
4. Render.com이 자동으로 재배포 (약 1~2분)

---

## 완료 확인

배포 URL 접속 후 일정을 추가하고, 브라우저를 닫았다가 다시 열어도 일정이 유지되면 성공입니다.

Supabase 대시보드의 **Table Editor → events** 에서 저장된 데이터를 직접 확인할 수도 있습니다.

---

## 로컬 테스트 (선택)

```bash
# 환경변수 설정 후 실행
export SUPABASE_URL=https://xxxxxxxxxxxx.supabase.co
export SUPABASE_KEY=eyJhbGci...
pip install -r requirements.txt
python app.py
```

---

## Netlify 환경변수와 보안 (Phase 0)

Google 캘린더 프록시(`netlify/functions/gcal.js`)는 앱 토큰 인증을 요구합니다.
아래 환경변수를 Netlify **Site configuration > Environment variables**에 설정한 뒤 재배포하세요.

| Key | 설명 |
|-----|------|
| `APP_PROXY_TOKEN` | 앱 토큰. 없으면 `ICLOUD_PROXY_TOKEN` 값을 재사용합니다 |
| `ICLOUD_PROXY_TOKEN` | iCloud 프록시 토큰. `APP_PROXY_TOKEN`이 없으면 Google 프록시 인증에도 이 값을 사용합니다 |
| `GOOGLE_CLIENT_SECRET` | **필수.** Google OAuth 클라이언트 보안 비밀번호. 환경변수로만 설정합니다 |

주의 사항:

- 프론트엔드는 설정 화면의 연동 토큰(iCloud 토큰 입력칸에 저장한 값)을
  Google 프록시에도 `X-App-Token` 헤더로 보냅니다. 따라서 보통은
  `ICLOUD_PROXY_TOKEN` 하나만 설정해 재사용하는 것을 권장합니다.
  `APP_PROXY_TOKEN`을 따로 설정하려면 두 값을 같게 맞춰야 합니다.
- 클라이언트 보안 비밀번호(secret)는 더 이상 앱 설정 화면에서 입력받지 않고,
  DB(`settings` 테이블)에도 저장하지 않습니다. 요청에 포함되어 있어도 무시됩니다.
- `GOOGLE_CLIENT_SECRET` 환경변수가 설정되어 있지 않으면 Google 연동이 끊깁니다.
  배포 전에 환경변수를 먼저 설정하세요.
- 토큰 환경변수가 없으면 Google 프록시는 503을, 토큰이 틀리면 401을 반환합니다.

---

## iCloud Calendar 선택 연동

iPhone의 iCloud 캘린더 일정도 선택적으로 읽고 쓸 수 있습니다. 아래 환경변수를
설정한 경우에만 웹앱에서 iCloud 연동 UI가 활성화됩니다.

```bash
export ICLOUD_EMAIL=your-apple-account@example.com
export ICLOUD_APP_PASSWORD=xxxx-xxxx-xxxx-xxxx
export ICLOUD_CALENDAR_NAME=Calendar
```

Apple 계정의 기본 암호가 아니라 앱 전용 암호를 사용해야 합니다. 전체 설정
방법은 [ICLOUD_SETUP.md](ICLOUD_SETUP.md)를 참고하세요.
