// AI 접근 API — Muse·Claude 등 AI 클라이언트용 개인 액세스 토큰 인증 API.
//
// 인증: Authorization: Bearer <토큰 원문>
//   토큰은 앱 설정 화면에서 발급되며 DB(api_tokens)에는 SHA-256 해시만 있다.
//   이 함수는 service role 키로 해시를 조회해 사용자를 특정하고,
//   모든 쿼리에 user_id 조건을 걸어 본인 데이터만 다룬다.
//   토큰 원문과 service role 키는 로그·응답에 남기지 않는다.
//
// 엔드포인트 (netlify.toml의 /api/ai/* 리다이렉트 경유)
//   GET    /api/ai/briefing?date=YYYY-MM-DD   아침 브리핑용 묶음 조회
//   GET    /api/ai/events?from&to&q           일정 조회/검색
//   POST   /api/ai/events                     일정 생성
//   PATCH  /api/ai/events/:id                 일정 부분 수정 (completed 포함)
//   DELETE /api/ai/events/:id                 일정 삭제
//   GET    /api/ai/tasks?status=inbox         Inbox 할 일 조회
//   POST   /api/ai/tasks                      할 일 추가
//   PATCH  /api/ai/tasks/:id                  할 일 수정/완료
//
// 외부 캘린더(gcal/icloud source) 행은 조회에만 포함하고 수정·삭제는 막는다.
// 반복 일정(recurrence)은 조회 범위 안의 occurrence로 펼쳐서 반환한다.
// occurrence id는 "마스터id@YYYY-MM-DD"이며 수정·삭제는 마스터 id로만 한다.
// reminderMinutes는 시작 몇 분 전 알림인지의 배열이다.
// 시간 표시는 프론트엔드와 같은 규칙(Asia/Seoul date/time/endTime/endDate)이다.

const { createHash, randomUUID } = require('node:crypto');

const TIMEZONE = 'Asia/Seoul';
const ALLOWED_ORIGINS = new Set([
  'https://hbyim.github.io',
  'https://yimschedulers.netlify.app',
]);

function sbUrl() {
  return (process.env.SUPABASE_URL || '').replace(/\/$/, '');
}
function serviceRoleKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}

class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin)
      ? origin
      : 'https://yimschedulers.netlify.app',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Origin',
  };
}

function jsonResponse(statusCode, data, origin) {
  return { statusCode, headers: corsHeaders(origin), body: JSON.stringify(data) };
}

function sbHeaders(prefer = 'return=representation') {
  const key = serviceRoleKey();
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Prefer: prefer,
  };
}

// Supabase REST 호출. 실패 시 내부 오류 원문은 로그에만 남기고 일반 메시지를 던진다.
async function sb(path, options = {}) {
  if (!sbUrl() || !serviceRoleKey()) {
    throw new HttpError(503, 'Netlify 환경변수 SUPABASE_URL과 SUPABASE_SERVICE_ROLE_KEY가 필요합니다. 설정한 뒤 재배포하세요.');
  }
  const res = await fetch(`${sbUrl()}/rest/v1/${path}`, {
    ...options,
    headers: { ...sbHeaders(options.prefer), ...(options.headers || {}) },
  });
  if (!res.ok) {
    console.error('Supabase REST error', options.method || 'GET', path.split('?')[0], res.status);
    throw new HttpError(502, '데이터베이스 요청에 실패했습니다.');
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function hashToken(raw) {
  return createHash('sha256').update(String(raw), 'utf8').digest('hex');
}

// Bearer 토큰 인증. 성공하면 { userId, scopes, tokenId }를 반환한다.
async function authenticate(event) {
  const header = event.headers?.authorization || event.headers?.Authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(String(header).trim());
  if (!match) throw new HttpError(401, 'Authorization: Bearer <토큰> 헤더가 필요합니다.');
  const rows = await sb(
    `api_tokens?token_hash=eq.${hashToken(match[1].trim())}&select=id,user_id,scopes,revoked_at`,
  );
  const token = rows?.[0];
  if (!token || token.revoked_at) throw new HttpError(401, '토큰이 올바르지 않거나 폐기됐습니다.');
  // 마지막 사용 시각 기록은 인증 성공을 막지 않는다.
  sb(`api_tokens?id=eq.${encodeURIComponent(token.id)}`, {
    method: 'PATCH',
    prefer: 'return=minimal',
    body: JSON.stringify({ last_used_at: new Date().toISOString() }),
  }).catch(() => {});
  return { userId: token.user_id, scopes: token.scopes || [], tokenId: token.id };
}

function requireScope(auth, scope) {
  if (!auth.scopes.includes(scope)) {
    throw new HttpError(403, `이 토큰에는 '${scope}' 권한이 없습니다.`);
  }
}

// ─── 시간 변환 (프론트엔드 _toFront/_toDb와 같은 규칙) ──────────────────────
function pad(n) { return String(n).padStart(2, '0'); }
function shiftDate(dateString, days) {
  const [y, m, d] = dateString.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
function seoulParts(iso) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${hour}:${get('minute')}` };
}
function todaySeoul() {
  return seoulParts(new Date().toISOString()).date;
}
function isValidDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(v || '') && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}
function isValidTime(v) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '');
}

const EVENT_COLUMNS = 'id,space_id,title,location,note,starts_at,ends_at,all_day,priority,completed,source,source_id,recurrence,reminder_minutes';
const TASK_COLUMNS = 'id,space_id,title,note,status,priority,deadline,completed_at,created_at';

// ─── 반복 일정 펼침 (프론트엔드와 같은 규칙) ─────────────────────────────────
function recParseDate(ds) { const [y, m, d] = ds.split('-').map(Number); return { y, m, d }; }
function recFmtDate(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
function recAddDays(ds, n) {
  const { y, m, d } = recParseDate(ds);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return recFmtDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}
function recWeekday(ds) {
  const { y, m, d } = recParseDate(ds);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function expandRecurrenceDates(masterDate, recurrence, rangeStart, rangeEnd) {
  if (!masterDate || !recurrence || !['daily', 'weekly', 'monthly'].includes(recurrence.freq)) return [];
  const interval = Math.max(1, Math.floor(recurrence.interval) || 1);
  const until = recurrence.until || null;
  const count = recurrence.count ? Math.max(1, Math.floor(recurrence.count)) : null;
  const exceptions = new Set(recurrence.exceptions || []);
  const out = [];
  let generated = 0;
  const emit = (ds) => {
    if (until && ds > until) return false;
    if (count && generated >= count) return false;
    generated += 1;
    if (ds >= rangeStart && ds <= rangeEnd && !exceptions.has(ds)) out.push(ds);
    return true;
  };
  const hardStop = until && until < rangeEnd ? until : rangeEnd;
  if (recurrence.freq === 'daily') {
    for (let ds = masterDate, guard = 0; ds <= hardStop && guard < 10000; ds = recAddDays(ds, interval), guard++) {
      if (!emit(ds)) break;
    }
  } else if (recurrence.freq === 'weekly') {
    const days = [...new Set((recurrence.byWeekday?.length ? recurrence.byWeekday : [recWeekday(masterDate)])
      .map(Number).filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b);
    if (!days.length) return [];
    let weekStart = recAddDays(masterDate, -recWeekday(masterDate));
    for (let guard = 0; weekStart <= hardStop && guard < 2000; weekStart = recAddDays(weekStart, 7 * interval), guard++) {
      let stop = false;
      for (const dow of days) {
        const ds = recAddDays(weekStart, dow);
        if (ds < masterDate) continue;
        if (ds > hardStop && (!count || generated >= count)) { stop = true; break; }
        if (ds > hardStop) continue;
        if (!emit(ds)) { stop = true; break; }
      }
      if (stop || (count && generated >= count)) break;
    }
  } else {
    const { y, m, d: anchorDay } = recParseDate(masterDate);
    for (let i = 0, guard = 0; guard < 2000; i += interval, guard++) {
      const totalMonths = (m - 1) + i;
      const yy = y + Math.floor(totalMonths / 12), mm = (totalMonths % 12) + 1;
      const lastDay = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
      const ds = recFmtDate(yy, mm, Math.min(anchorDay, lastDay));
      if (ds > hardStop) break;
      if (!emit(ds)) break;
    }
  }
  return out;
}

function validateRecurrence(input, startDate) {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'recurrence는 객체여야 합니다. 예: {"freq":"weekly","interval":1,"byWeekday":[1,3]}');
  }
  if (!['daily', 'weekly', 'monthly'].includes(input.freq)) {
    throw new HttpError(400, 'recurrence.freq는 daily, weekly, monthly 중 하나여야 합니다.');
  }
  const interval = input.interval === undefined ? 1 : Math.floor(Number(input.interval));
  if (!interval || interval < 1 || interval > 99) throw new HttpError(400, 'recurrence.interval은 1~99 사이여야 합니다.');
  let byWeekday = null;
  if (input.freq === 'weekly') {
    const raw = Array.isArray(input.byWeekday) && input.byWeekday.length
      ? input.byWeekday : [recWeekday(startDate)];
    byWeekday = [...new Set(raw.map(Number))].sort((a, b) => a - b);
    if (byWeekday.some(d => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new HttpError(400, 'recurrence.byWeekday는 0(일)~6(토) 배열이어야 합니다.');
    }
  }
  let until = null;
  if (input.until !== undefined && input.until !== null) {
    if (!isValidDate(input.until)) throw new HttpError(400, 'recurrence.until은 YYYY-MM-DD 형식이어야 합니다.');
    if (input.until < startDate) throw new HttpError(400, 'recurrence.until이 date보다 빠릅니다.');
    until = input.until;
  }
  let count = null;
  if (input.count !== undefined && input.count !== null) {
    count = Math.floor(Number(input.count));
    if (!count || count < 1 || count > 999) throw new HttpError(400, 'recurrence.count는 1~999 사이여야 합니다.');
  }
  let exceptions = [];
  if (input.exceptions !== undefined) {
    if (!Array.isArray(input.exceptions) || input.exceptions.some(d => !isValidDate(d))) {
      throw new HttpError(400, 'recurrence.exceptions는 YYYY-MM-DD 배열이어야 합니다.');
    }
    exceptions = [...new Set(input.exceptions)].sort();
  }
  return { freq: input.freq, interval, byWeekday, until, count, exceptions };
}
function validateReminderMinutes(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new HttpError(400, 'reminderMinutes는 분 단위 숫자 배열이어야 합니다. 예: [0,10]');
  const values = [...new Set(input.map(v => Math.floor(Number(v))))].sort((a, b) => a - b);
  if (values.length > 10 || values.some(v => !Number.isInteger(v) || v < 0 || v > 10080)) {
    throw new HttpError(400, 'reminderMinutes 값은 0~10080(1주일) 사이여야 합니다.');
  }
  return values;
}

function eventToApi(row, spaceNames = {}) {
  const start = seoulParts(row.starts_at);
  const end = seoulParts(row.ends_at);
  const allDay = !!row.all_day;
  let endDate = null;
  if (allDay) {
    const last = shiftDate(end.date, -1);
    if (last > start.date) endDate = last;
  } else if (end.date > start.date) {
    endDate = end.date;
  }
  return {
    id: row.id,
    title: row.title,
    date: start.date,
    time: allDay ? null : start.time,
    endTime: allDay ? null : end.time,
    endDate,
    allDay,
    location: row.location || null,
    note: row.note || null,
    priority: ['high', 'mid', 'low'].includes(row.priority) ? row.priority : 'mid',
    completed: !!row.completed,
    source: row.source || 'local',
    spaceId: row.space_id || null,
    spaceName: row.space_id ? (spaceNames[row.space_id] || null) : null,
    // 외부 캘린더 메타 행의 recurrence/reminder는 복사본이라 노출하지 않는다.
    recurrence: row.source && row.source !== 'local' ? null : (row.recurrence || null),
    reminderMinutes: row.source && row.source !== 'local'
      ? [] : (Array.isArray(row.reminder_minutes) ? row.reminder_minutes : []),
  };
}

// 행 하나를 API 일정 목록으로 바꾼다. 반복 마스터는 범위 안 occurrence로 펼친다.
function expandRowToApi(row, spaceNames, rangeStart, rangeEnd) {
  const base = eventToApi(row, spaceNames);
  if (!row.recurrence || (row.source && row.source !== 'local')) return [base];
  const spanDays = base.endDate
    ? Math.round((Date.parse(base.endDate) - Date.parse(base.date)) / 86400000) : 0;
  const dates = expandRecurrenceDates(base.date, row.recurrence, shiftDate(rangeStart, -spanDays), rangeEnd);
  return dates.map(ds => ({
    ...base,
    id: `${row.id}@${ds}`,
    masterId: row.id,
    occurrenceDate: ds,
    isOccurrence: true,
    date: ds,
    endDate: spanDays ? shiftDate(ds, spanDays) : null,
    completed: false,
  }));
}
function overlapsRange(ev, rangeStart, rangeEnd) {
  const last = ev.endDate && ev.endDate > ev.date ? ev.endDate : ev.date;
  return ev.date <= rangeEnd && last >= rangeStart;
}

function taskToApi(row, spaceNames = {}) {
  return {
    id: row.id,
    title: row.title,
    note: row.note || null,
    status: row.status,
    priority: ['high', 'mid', 'low'].includes(row.priority) ? row.priority : 'mid',
    deadline: row.deadline || null,
    completedAt: row.completed_at || null,
    spaceId: row.space_id || null,
    spaceName: row.space_id ? (spaceNames[row.space_id] || null) : null,
    createdAt: row.created_at || null,
  };
}

async function loadSpaces(userId) {
  const rows = await sb(
    `spaces?user_id=eq.${encodeURIComponent(userId)}&select=id,legacy_id,name,color,sort_order&order=sort_order.asc,created_at.asc`,
  );
  return rows || [];
}

// spaceId(uuid/legacy_id) 또는 spaceName으로 스페이스를 찾는다. 못 찾으면 400.
function resolveSpace(spaces, input) {
  if (input.spaceId === null || input.spaceName === null) return null;
  const wantedId = input.spaceId ? String(input.spaceId) : null;
  const wantedName = input.spaceName ? String(input.spaceName).trim() : null;
  if (!wantedId && !wantedName) return undefined; // 지정 없음 = 변경 안 함/없음
  const found = spaces.find((sp) =>
    (wantedId && (sp.id === wantedId || sp.legacy_id === wantedId))
    || (wantedName && sp.name === wantedName));
  if (!found) {
    const names = spaces.map((sp) => sp.name).join(', ') || '(없음)';
    throw new HttpError(400, `스페이스를 찾을 수 없습니다. 사용 가능한 스페이스: ${names}`);
  }
  return found.id;
}

// API 입력(date/time/…)을 app_events 행으로 변환한다. 프론트 _toDb와 같은 규칙.
function eventInputToRow(userId, input, spaceId) {
  const title = String(input.title || '').trim();
  if (!title) throw new HttpError(400, 'title이 필요합니다.');
  if (!isValidDate(input.date)) throw new HttpError(400, 'date는 YYYY-MM-DD 형식이어야 합니다.');
  const allDay = input.allDay === true || !input.time;
  if (!allDay && !isValidTime(input.time)) throw new HttpError(400, 'time은 HH:MM 형식이어야 합니다.');
  if (input.endTime && !isValidTime(input.endTime)) throw new HttpError(400, 'endTime은 HH:MM 형식이어야 합니다.');
  if (input.endDate && !isValidDate(input.endDate)) throw new HttpError(400, 'endDate는 YYYY-MM-DD 형식이어야 합니다.');
  if (input.endDate && input.endDate < input.date) throw new HttpError(400, 'endDate가 date보다 빠릅니다.');
  const endDate = input.endDate && input.endDate > input.date ? input.endDate : null;

  const startMs = Date.parse(`${input.date}T${allDay ? '00:00' : input.time}:00+09:00`);
  let endMs;
  if (allDay) {
    endMs = Date.parse(`${shiftDate(endDate || input.date, 1)}T00:00:00+09:00`);
  } else if (!input.endTime) {
    endMs = startMs + 3600000;
  } else {
    endMs = Date.parse(`${endDate || input.date}T${input.endTime}:00+09:00`);
    if (endMs < startMs) endMs += 86400000; // 자정을 넘기는 일정
    else if (endMs === startMs) endMs += 3600000;
  }
  return {
    user_id: userId,
    space_id: spaceId ?? null,
    title,
    location: input.location ? String(input.location) : null,
    note: input.note ? String(input.note) : null,
    starts_at: new Date(startMs).toISOString(),
    ends_at: new Date(endMs).toISOString(),
    all_day: allDay,
    timezone: TIMEZONE,
    priority: ['high', 'mid', 'low'].includes(input.priority) ? input.priority : 'mid',
    completed: !!input.completed,
    source: 'local',
    recurrence: validateRecurrence(input.recurrence, input.date),
    reminder_minutes: validateReminderMinutes(input.reminderMinutes),
  };
}

function dayRangeUtc(date) {
  const start = new Date(Date.parse(`${date}T00:00:00+09:00`)).toISOString();
  const end = new Date(Date.parse(`${shiftDate(date, 1)}T00:00:00+09:00`)).toISOString();
  return { start, end };
}

async function listEvents(userId, { from, to, q } = {}) {
  const spaces = await loadSpaces(userId);
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  if (from && !isValidDate(from)) throw new HttpError(400, 'from은 YYYY-MM-DD 형식이어야 합니다.');
  if (to && !isValidDate(to)) throw new HttpError(400, 'to는 YYYY-MM-DD 형식이어야 합니다.');
  if (from && to && to < from) throw new HttpError(400, 'to가 from보다 빠릅니다.');
  // 반복 마스터는 범위보다 먼저 시작할 수 있어 날짜 필터 없이 가져와 JS에서 펼친다.
  const params = [
    `user_id=eq.${encodeURIComponent(userId)}`,
    `select=${EVENT_COLUMNS}`,
    'order=starts_at.asc',
    'limit=1000',
  ];
  if (q) {
    const term = String(q).replace(/[%_,()"]/g, ' ').trim();
    if (term) params.push(`or=${encodeURIComponent(`(title.ilike.*${term}*,note.ilike.*${term}*,location.ilike.*${term}*)`)}`);
  }
  const rows = await sb(`app_events?${params.join('&')}`);
  // 범위를 지정하지 않으면 오늘 기준 -30일~+180일로 펼친다.
  const rangeStart = from || shiftDate(todaySeoul(), -30);
  const rangeEnd = to || shiftDate(rangeStart, from ? 366 : 210);
  const events = [];
  (rows || []).forEach((row) => {
    expandRowToApi(row, spaceNames, rangeStart, rangeEnd).forEach((ev) => {
      // 범위 지정 시에는 범위와 겹치는 것만, 미지정 시에는 단발 일정 전체 + 펼친 occurrence를 준다.
      if ((from || to) && !overlapsRange(ev, rangeStart, rangeEnd)) return;
      events.push(ev);
    });
  });
  events.sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));
  return events.slice(0, 1000);
}

async function getBriefing(userId, date) {
  const target = date || todaySeoul();
  if (!isValidDate(target)) throw new HttpError(400, 'date는 YYYY-MM-DD 형식이어야 합니다.');
  const spaces = await loadSpaces(userId);
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  const { start, end } = dayRangeUtc(target);
  const [eventRows, recurringRows, taskRows, noteRows] = await Promise.all([
    sb(`app_events?user_id=eq.${encodeURIComponent(userId)}&select=${EVENT_COLUMNS}`
      + `&starts_at=lt.${encodeURIComponent(end)}&ends_at=gt.${encodeURIComponent(start)}&order=starts_at.asc`),
    // 반복 마스터는 시작일이 범위 밖이어도 그날 occurrence가 있을 수 있다.
    sb(`app_events?user_id=eq.${encodeURIComponent(userId)}&select=${EVENT_COLUMNS}`
      + '&recurrence=not.is.null&source=eq.local&order=starts_at.asc'),
    sb(`tasks?user_id=eq.${encodeURIComponent(userId)}&select=${TASK_COLUMNS}`
      + '&status=eq.inbox&order=created_at.desc&limit=100'),
    sb(`notes?user_id=eq.${encodeURIComponent(userId)}&select=id,space_id,title,body,created_at`
      + '&order=created_at.desc&limit=20'),
  ]);
  return {
    date: target,
    timezone: TIMEZONE,
    events: [...new Map([...(eventRows || []), ...(recurringRows || [])].map((r) => [r.id, r])).values()]
      .flatMap((row) => expandRowToApi(row, spaceNames, target, target))
      .filter((ev) => overlapsRange(ev, target, target))
      .sort((a, b) => (a.time || '').localeCompare(b.time || '')),
    inboxTasks: (taskRows || []).map((row) => taskToApi(row, spaceNames)),
    notes: (noteRows || []).map((row) => ({
      id: row.id,
      title: row.title,
      body: row.body || null,
      spaceId: row.space_id || null,
      spaceName: row.space_id ? (spaceNames[row.space_id] || null) : null,
      createdAt: row.created_at || null,
    })),
    spaces: spaces.map((sp) => ({ id: sp.id, name: sp.name, color: sp.color })),
  };
}

async function createEvent(userId, input = {}) {
  const spaces = await loadSpaces(userId);
  const spaceId = resolveSpace(spaces, input);
  const row = eventInputToRow(userId, input, spaceId === undefined ? null : spaceId);
  const rows = await sb('app_events', { method: 'POST', body: JSON.stringify(row) });
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  return eventToApi(rows[0], spaceNames);
}

async function fetchOwnEvent(userId, id) {
  if (String(id).includes('@')) {
    throw new HttpError(400, '반복 일정의 occurrence id로는 수정·삭제할 수 없습니다. masterId로 반복 일정 전체를 수정하거나, recurrence.exceptions에 날짜를 추가해 그날만 제외하세요.');
  }
  const rows = await sb(
    `app_events?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&select=${EVENT_COLUMNS}`,
  );
  const row = rows?.[0];
  if (!row) throw new HttpError(404, '일정을 찾을 수 없습니다.');
  if (row.source !== 'local') {
    throw new HttpError(403, 'Google/iCloud 캘린더 일정은 이 API로 수정·삭제할 수 없습니다. 해당 캘린더에서 변경하세요.');
  }
  return row;
}

async function updateEvent(userId, id, input = {}) {
  const existing = await fetchOwnEvent(userId, id);
  const spaces = await loadSpaces(userId);
  const current = eventToApi(existing);
  const merged = { ...current, ...input };
  const resolved = resolveSpace(spaces, input);
  const spaceId = resolved === undefined ? existing.space_id : resolved;
  const row = eventInputToRow(userId, merged, spaceId);
  delete row.user_id;
  delete row.source;
  const rows = await sb(
    `app_events?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}`,
    { method: 'PATCH', body: JSON.stringify(row) },
  );
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  return eventToApi(rows[0], spaceNames);
}

async function deleteEvent(userId, id) {
  await fetchOwnEvent(userId, id);
  await sb(
    `app_events?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}`,
    { method: 'DELETE', prefer: 'return=minimal' },
  );
  return { ok: true, id };
}

async function listTasks(userId, status = 'inbox') {
  const spaces = await loadSpaces(userId);
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  const params = [
    `user_id=eq.${encodeURIComponent(userId)}`,
    `select=${TASK_COLUMNS}`,
    'order=created_at.desc',
    'limit=200',
  ];
  if (status && status !== 'all') {
    if (!['inbox', 'scheduled', 'done', 'dropped'].includes(status)) {
      throw new HttpError(400, 'status는 inbox, scheduled, done, dropped, all 중 하나여야 합니다.');
    }
    params.push(`status=eq.${status}`);
  }
  const rows = await sb(`tasks?${params.join('&')}`);
  return (rows || []).map((row) => taskToApi(row, spaceNames));
}

async function createTask(userId, input = {}) {
  const title = String(input.title || '').trim();
  if (!title) throw new HttpError(400, 'title이 필요합니다.');
  const spaces = await loadSpaces(userId);
  const spaceId = resolveSpace(spaces, input);
  const id = randomUUID();
  const row = {
    id,
    user_id: userId,
    // 프론트엔드는 legacy_id가 있는 tasks만 Inbox에 표시하므로 같은 규칙으로 채운다.
    legacy_id: `inbox:${id}`,
    space_id: spaceId === undefined ? null : spaceId,
    title,
    note: input.note ? String(input.note) : null,
    status: 'inbox',
    priority: ['high', 'mid', 'low'].includes(input.priority) ? input.priority : 'mid',
  };
  const rows = await sb('tasks', { method: 'POST', body: JSON.stringify(row) });
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  return taskToApi(rows[0], spaceNames);
}

async function updateTask(userId, id, input = {}) {
  const existingRows = await sb(
    `tasks?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&select=${TASK_COLUMNS}`,
  );
  if (!existingRows?.[0]) throw new HttpError(404, '할 일을 찾을 수 없습니다.');
  const patch = {};
  if (input.title !== undefined) {
    const title = String(input.title || '').trim();
    if (!title) throw new HttpError(400, 'title이 필요합니다.');
    patch.title = title;
  }
  if (input.note !== undefined) patch.note = input.note ? String(input.note) : null;
  if (input.priority !== undefined) {
    if (!['high', 'mid', 'low'].includes(input.priority)) {
      throw new HttpError(400, 'priority는 high, mid, low 중 하나여야 합니다.');
    }
    patch.priority = input.priority;
  }
  if (input.spaceId !== undefined || input.spaceName !== undefined) {
    const spaces = await loadSpaces(userId);
    patch.space_id = resolveSpace(spaces, input) ?? null;
  }
  // completed: true/false 또는 status 직접 지정 둘 다 받는다.
  if (input.completed !== undefined) {
    patch.status = input.completed ? 'done' : 'inbox';
    patch.completed_at = input.completed ? new Date().toISOString() : null;
  }
  if (input.status !== undefined) {
    if (!['inbox', 'scheduled', 'done', 'dropped'].includes(input.status)) {
      throw new HttpError(400, 'status는 inbox, scheduled, done, dropped 중 하나여야 합니다.');
    }
    patch.status = input.status;
    patch.completed_at = input.status === 'done' ? new Date().toISOString() : null;
  }
  if (!Object.keys(patch).length) throw new HttpError(400, '수정할 항목이 없습니다.');
  const rows = await sb(
    `tasks?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
  const spaces = await loadSpaces(userId);
  const spaceNames = Object.fromEntries(spaces.map((sp) => [sp.id, sp.name]));
  return taskToApi(rows[0], spaceNames);
}

function normalizeRoute(path = '') {
  return path
    .replace(/^\/\.netlify\/functions\/ai/, '')
    .replace(/^\/api\/ai/, '')
    .replace(/\/+$/, '') || '/';
}

exports.handler = async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin || '';
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }
  const route = normalizeRoute(event.path);
  const method = event.httpMethod || 'GET';
  const qs = event.queryStringParameters || {};
  try {
    const auth = await authenticate(event);
    let body = {};
    if (event.body) {
      try { body = JSON.parse(event.body); } catch { throw new HttpError(400, 'JSON 본문이 올바르지 않습니다.'); }
    }

    if (route === '/briefing' && method === 'GET') {
      requireScope(auth, 'read');
      return jsonResponse(200, await getBriefing(auth.userId, qs.date), origin);
    }
    if (route === '/events' && method === 'GET') {
      requireScope(auth, 'read');
      return jsonResponse(200, { events: await listEvents(auth.userId, qs) }, origin);
    }
    if (route === '/events' && method === 'POST') {
      requireScope(auth, 'write');
      return jsonResponse(201, await createEvent(auth.userId, body), origin);
    }
    const eventMatch = /^\/events\/(.+)$/.exec(route);
    if (eventMatch && method === 'PATCH') {
      requireScope(auth, 'write');
      return jsonResponse(200, await updateEvent(auth.userId, decodeURIComponent(eventMatch[1]), body), origin);
    }
    if (eventMatch && method === 'DELETE') {
      requireScope(auth, 'write');
      return jsonResponse(200, await deleteEvent(auth.userId, decodeURIComponent(eventMatch[1])), origin);
    }
    if (route === '/tasks' && method === 'GET') {
      requireScope(auth, 'read');
      return jsonResponse(200, { tasks: await listTasks(auth.userId, qs.status || 'inbox') }, origin);
    }
    if (route === '/tasks' && method === 'POST') {
      requireScope(auth, 'write');
      return jsonResponse(201, await createTask(auth.userId, body), origin);
    }
    const taskMatch = /^\/tasks\/(.+)$/.exec(route);
    if (taskMatch && method === 'PATCH') {
      requireScope(auth, 'write');
      return jsonResponse(200, await updateTask(auth.userId, decodeURIComponent(taskMatch[1]), body), origin);
    }
    return jsonResponse(404, { error: 'Not found' }, origin);
  } catch (error) {
    if (error instanceof HttpError) {
      return jsonResponse(error.statusCode, { error: error.message }, origin);
    }
    console.error('ai handler error', error);
    return jsonResponse(500, { error: '서버 오류가 발생했습니다.' }, origin);
  }
};

// MCP 함수(mcp.js)와 테스트가 공유하는 내부 코어
exports._ai = {
  authenticate,
  requireScope,
  getBriefing,
  listEvents,
  createEvent,
  updateEvent,
  deleteEvent,
  listTasks,
  createTask,
  updateTask,
  expandRecurrenceDates,
  HttpError,
};
