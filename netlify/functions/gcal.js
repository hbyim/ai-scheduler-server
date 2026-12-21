const { timingSafeEqual } = require('node:crypto');
const { recurrenceLines, parseRecurrenceLines } = require('./_rrule');

const TIMEZONE = 'Asia/Seoul';
const GCAL_API = 'https://www.googleapis.com/calendar/v3';
const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar';
const ALLOWED_ORIGINS = new Set([
  'https://hbyim.github.io',
  'https://yimschedulers.netlify.app',
]);

// 환경변수는 호출 시점에 읽는다 (테스트 격리와 재배포 없는 값 교체 대비).
function sbUrl() {
  return (process.env.SUPABASE_URL || '').replace(/\/$/, '');
}
function serviceRoleKey() {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}
function ownerEmail() {
  return String(process.env.APP_OWNER_EMAIL || 'yim.hongbin@gmail.com').trim().toLowerCase();
}

// 설정 누락은 일반 500이 아니라 503으로 드러낸다. 비밀값 자체는 응답에 넣지 않는다.
class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.statusCode = 503;
  }
}
function requireServiceRole() {
  if (!sbUrl() || !serviceRoleKey()) {
    throw new ConfigError('Netlify 환경변수 SUPABASE_URL과 SUPABASE_SERVICE_ROLE_KEY가 필요합니다. 설정한 뒤 재배포하세요.');
  }
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin)
      ? origin
      : 'https://hbyim.github.io',
    'Access-Control-Allow-Headers': 'Content-Type, X-App-Token',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Origin',
  };
}

function jsonResponse(statusCode, data, origin) {
  return {
    statusCode,
    headers: corsHeaders(origin),
    body: JSON.stringify(data),
  };
}

function htmlResponse(body) {
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
    body,
  };
}

function secureEqual(left, right) {
  const a = Buffer.from(left || '');
  const b = Buffer.from(right || '');
  return a.length === b.length && timingSafeEqual(a, b);
}

// 앱 토큰 인증 (Phase 0 응급 조치).
// APP_PROXY_TOKEN을 우선 사용하고, 없으면 기존 ICLOUD_PROXY_TOKEN을 재사용한다.
// 프론트엔드는 localStorage에 저장된 연동 토큰을 X-App-Token 헤더로 보낸다.
// 따라서 두 환경변수를 따로 설정할 경우 값이 같아야 하며,
// 보통은 ICLOUD_PROXY_TOKEN 하나만 설정해 재사용하는 것을 권장한다.
function authorizeApp(event, origin) {
  const expected = process.env.APP_PROXY_TOKEN || process.env.ICLOUD_PROXY_TOKEN || '';
  if (!expected) {
    return jsonResponse(503, {
      error: 'Netlify 환경변수 APP_PROXY_TOKEN(또는 ICLOUD_PROXY_TOKEN)이 설정되지 않았습니다. 환경변수를 설정한 뒤 재배포하세요.',
    }, origin);
  }
  const supplied = event.headers?.['x-app-token']
    || event.headers?.['X-App-Token']
    || '';
  if (!secureEqual(supplied, expected)) {
    return jsonResponse(401, { error: '앱 연동 토큰이 올바르지 않습니다. 설정에서 연동 토큰을 확인하세요.' }, origin);
  }
  return null;
}

function sbServiceHeaders(prefer = 'return=representation') {
  const key = serviceRoleKey();
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
    Prefer: prefer,
  };
}

// oauth_tokens.user_id 결정: APP_OWNER_EMAIL 계정을 Auth Admin API에서 찾는다.
// 단일 사용자 앱이라 모듈 수준 캐시로 충분하다.
let ownerCache = null; // { email, id }
async function ownerUserId() {
  requireServiceRole();
  const email = ownerEmail();
  if (ownerCache && ownerCache.email === email) return ownerCache.id;
  const res = await fetch(`${sbUrl()}/auth/v1/admin/users?per_page=1000`, {
    headers: sbServiceHeaders(),
  });
  if (!res.ok) {
    console.error('Supabase Auth Admin API error', res.status);
    throw new ConfigError('서버 설정을 확인하지 못했습니다. SUPABASE_SERVICE_ROLE_KEY를 확인하세요.');
  }
  const data = await res.json().catch(() => ({}));
  const user = (data.users || []).find(u => String(u.email || '').toLowerCase() === email);
  if (!user?.id) {
    console.error('Owner user not found for APP_OWNER_EMAIL');
    throw new ConfigError('서버 설정을 확인하지 못했습니다. APP_OWNER_EMAIL 계정이 Supabase Auth에 있는지 확인하세요.');
  }
  ownerCache = { email, id: user.id };
  return user.id;
}

const DEFAULT_REDIRECT = 'https://yimschedulers.netlify.app/.netlify/functions/gcal/callback';

async function loadOauth() {
  // 클라이언트 ID/secret/redirect는 환경변수 전용이다.
  // settings 테이블(google_oauth) 경로는 제거했으므로, 값이 없으면
  // Netlify 환경변수 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET를 설정해야 한다.
  return {
    client_id: String(process.env.GOOGLE_CLIENT_ID || '').trim(),
    client_secret: String(process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    redirect_uri: String(process.env.GOOGLE_REDIRECT_URI || DEFAULT_REDIRECT).trim(),
  };
}

function normalizeRoute(path = '') {
  return path
    .replace(/^\/\.netlify\/functions\/gcal/, '')
    .replace(/^\/api\/gcal/, '')
    .replace(/^\/api\/auth/, '')
    .replace(/\/+$/, '') || '/';
}

function pad(n) { return String(n).padStart(2, '0'); }
function toMinutes(t) { const [h, m] = t.split(':').map(Number); return h * 60 + m; }
function shiftDate(dateString, days) {
  const [y, m, d] = dateString.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

// 서버(Netlify)는 UTC로 동작하므로, Google dateTime은 Asia/Seoul 기준으로 변환한다.
function seoulParts(iso) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(iso));
  const get = (t) => parts.find((p) => p.type === t)?.value || '00';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${hour}:${get('minute')}` };
}

// 캘린더별 일정 ID 충돌 방지: 기본(primary) 캘린더는 기존 ID 형식을 유지하고,
// 그 외 캘린더는 캘린더 ID를 접두에 붙인다. calendarId는 수정/삭제 라우팅에 쓴다.
function gcalAppId(calendarId, eventId) {
  return !calendarId || calendarId === 'primary'
    ? `gcal_${eventId}`
    : `gcal_${calendarId}::${eventId}`;
}
function gcalToApp(ev, calendar = null) {
  const calendarId = calendar?.id || 'primary';
  const start = ev.start || {};
  const end = ev.end || {};
  let date = '';
  let time = null;
  let endTime = null;
  if (start.dateTime) {
    const parts = seoulParts(start.dateTime);
    date = parts.date;
    time = parts.time;
  } else {
    date = start.date || '';
  }
  let endDate = null;
  if (end.dateTime) {
    const parts = seoulParts(end.dateTime);
    endTime = parts.time;
    endDate = parts.date;
  } else if (end.date) {
    // 종일 일정의 end.date는 배타적(다음 날)이므로 하루를 뺀다.
    endDate = shiftDate(end.date, -1);
  }
  if (!endDate || endDate <= date) endDate = null;
  return {
    id: gcalAppId(calendarId, ev.id),
    gcalId: ev.id,
    calendarId,
    calendarName: calendar?.summary || null,
    calendarColor: calendar?.backgroundColor || null,
    title: ev.summary || '(제목 없음)',
    date,
    time,
    endTime,
    endDate,
    location: ev.location || null,
    note: ev.description || null,
    priority: 'mid',
    source: 'gcal',
    spaceId: ev.extendedProperties?.private?.spaceId || null,
    // singleEvents=true 조회에서는 occurrence가 이미 펼쳐져 오므로
    // recurrence를 실으면 프론트가 다시 펼쳐 중복된다. 마스터 단건 조회
    // (recurringEventId 없음)에서만 recurrence를 반환한다.
    recurrence: ev.recurringEventId ? null : parseRecurrenceLines(ev.recurrence),
    ...(ev.recurringEventId ? {
      isOccurrence: true,
      masterId: gcalAppId(calendarId, ev.recurringEventId),
      gcalMasterId: ev.recurringEventId,
      occurrenceDate: date,
    } : {}),
  };
}

function appToGcal(data) {
  const date = data.date || '';
  const time = data.time;
  const endTime = data.endTime;
  const endDate = data.endDate && data.endDate > date ? data.endDate : date;
  let start;
  let end;
  if (time) {
    start = { dateTime: `${date}T${time}:00`, timeZone: TIMEZONE };
    const startMin = toMinutes(time);
    if (endTime) {
      // 같은 날인데 종료가 시작보다 이르면 자정을 넘긴 일정으로 본다.
      const lastDate = endDate === date && toMinutes(endTime) <= startMin ? shiftDate(date, 1) : endDate;
      end = { dateTime: `${lastDate}T${endTime}:00`, timeZone: TIMEZONE };
    } else if (endDate !== date) {
      end = { dateTime: `${endDate}T${time}:00`, timeZone: TIMEZONE };
    } else {
      const tot = startMin + 60;
      const lastDate = tot >= 24 * 60 ? shiftDate(date, 1) : date;
      end = {
        dateTime: `${lastDate}T${pad(Math.floor(tot / 60) % 24)}:${pad(tot % 60)}:00`,
        timeZone: TIMEZONE,
      };
    }
  } else {
    start = { date };
    end = { date: shiftDate(endDate, 1) };
  }
  const body = {
    summary: data.title || '',
    location: data.location || '',
    description: data.note || '',
    start,
    end,
  };
  if (data.spaceId) {
    body.extendedProperties = { private: { spaceId: String(data.spaceId) } };
  }
  const lines = recurrenceLines(data.recurrence, data);
  if (lines.length) body.recurrence = lines;
  return body;
}

async function readTokens() {
  const userId = await ownerUserId();
  const res = await fetch(
    `${sbUrl()}/rest/v1/oauth_tokens?user_id=eq.${encodeURIComponent(userId)}&provider=eq.google&select=access_token,refresh_token,expires_at`,
    { headers: sbServiceHeaders() },
  );
  if (!res.ok) {
    console.error('oauth_tokens read error', res.status);
    throw new ConfigError('서버 설정을 확인하지 못했습니다. SUPABASE_SERVICE_ROLE_KEY를 확인하세요.');
  }
  const rows = await res.json().catch(() => []);
  return rows[0] || null;
}

async function saveTokens(tokens) {
  const userId = await ownerUserId();
  const current = (await readTokens()) || {};
  // Google 응답은 expires_in(초)으로 온다. oauth_tokens.expires_at(timestamptz)으로 변환해 저장한다.
  const expiresAt = tokens.expires_in
    ? new Date(Date.now() + Number(tokens.expires_in) * 1000).toISOString()
    : (tokens.expires_at || current.expires_at || null);
  const res = await fetch(`${sbUrl()}/rest/v1/oauth_tokens?on_conflict=user_id,provider`, {
    method: 'POST',
    headers: sbServiceHeaders('resolution=merge-duplicates,return=minimal'),
    body: JSON.stringify({
      user_id: userId,
      provider: 'google',
      access_token: tokens.access_token || current.access_token || null,
      refresh_token: tokens.refresh_token || current.refresh_token || null,
      expires_at: expiresAt,
    }),
  });
  if (!res.ok) {
    console.error('oauth_tokens save error', res.status);
    throw new ConfigError('Google 토큰을 저장하지 못했습니다. 서버 설정을 확인하세요.');
  }
}

async function deleteTokens() {
  const userId = await ownerUserId();
  const res = await fetch(
    `${sbUrl()}/rest/v1/oauth_tokens?user_id=eq.${encodeURIComponent(userId)}&provider=eq.google`,
    { method: 'DELETE', headers: sbServiceHeaders('return=minimal') },
  );
  if (!res.ok) {
    console.error('oauth_tokens delete error', res.status);
    throw new ConfigError('Google 토큰을 삭제하지 못했습니다. 서버 설정을 확인하세요.');
  }
}

async function refreshAccessToken(tokens, oauth) {
  if (!tokens?.refresh_token || !oauth.client_id || !oauth.client_secret) return null;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: oauth.client_id,
      client_secret: oauth.client_secret,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) return null;
  const refreshed = await res.json();
  await saveTokens({ ...tokens, ...refreshed });
  return { ...tokens, ...refreshed };
}

async function getAccessToken(oauth) {
  const tokens = await readTokens();
  if (!tokens?.access_token && !tokens?.refresh_token) return null;
  // 만료 1분 전까지는 저장된 access_token을 그대로 쓴다.
  const expiresMs = tokens.expires_at ? Date.parse(tokens.expires_at) : NaN;
  if (tokens.access_token && Number.isFinite(expiresMs) && expiresMs > Date.now() + 60000) {
    return tokens.access_token;
  }
  if (tokens.refresh_token) {
    const refreshed = await refreshAccessToken(tokens, oauth);
    if (refreshed?.access_token) return refreshed.access_token;
  }
  return tokens.access_token || null;
}

async function gcalRequest(method, path, accessToken, body) {
  const res = await fetch(`${GCAL_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { error: text }; }
  return { ok: res.ok, status: res.status, json };
}

exports.handler = async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin || '';
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }

  const route = normalizeRoute(event.path);
  const method = event.httpMethod || 'GET';
  const qs = event.queryStringParameters || {};

  // OAuth 콜백은 Google이 리다이렉트하는 요청이라 앱 토큰을 실을 수 없어 예외로 둔다.
  // (state 파라미터 검증은 다음 단계에서 추가 예정)
  if (!(route === '/callback' && method === 'GET')) {
    const authError = authorizeApp(event, origin);
    if (authError) return authError;
  }

  try {
    if ((route === '/status' || route === '/') && method === 'GET') {
      const tokens = await readTokens();
      return jsonResponse(200, { authenticated: Boolean(tokens?.refresh_token || tokens?.access_token) }, origin);
    }

    const oauth = await loadOauth();

    if (route === '/oauth' && method === 'GET') {
      return jsonResponse(200, {
        configured: Boolean(oauth.client_id && oauth.client_secret),
        client_id: oauth.client_id,
        redirect_uri: oauth.redirect_uri,
      }, origin);
    }

    if (route === '/oauth' && method === 'POST') {
      const data = event.body ? JSON.parse(event.body) : {};
      // 보안: client_secret은 요청에 포함되어 있어도 무시한다.
      // 클라이언트 ID/secret은 DB에 저장하지 않고 Netlify 환경변수로만 설정한다.
      if (!oauth.client_id) {
        return jsonResponse(503, {
          error: 'Netlify 환경변수 GOOGLE_CLIENT_ID가 설정되지 않았습니다. 환경변수를 설정한 뒤 재배포하세요.',
        }, origin);
      }
      if (data.client_id && String(data.client_id).trim() !== oauth.client_id) {
        return jsonResponse(400, {
          error: '클라이언트 ID는 Netlify 환경변수 GOOGLE_CLIENT_ID로만 변경할 수 있습니다.',
        }, origin);
      }
      return jsonResponse(200, {
        ok: true,
        configured: Boolean(oauth.client_id && oauth.client_secret),
        secret_configured: Boolean(oauth.client_secret),
        client_id: oauth.client_id,
        redirect_uri: oauth.redirect_uri,
      }, origin);
    }

    if (route === '/google' && method === 'GET') {
      if (!oauth.client_id) {
        return jsonResponse(503, {
          error: 'Google 클라이언트 ID가 없습니다. 설정에서 클라이언트 ID를 저장하고, Netlify 환경변수 GOOGLE_CLIENT_SECRET가 설정되어 있는지 확인한 뒤 다시 로그인하세요.',
        }, origin);
      }
      const params = new URLSearchParams({
        client_id: oauth.client_id,
        redirect_uri: oauth.redirect_uri,
        response_type: 'code',
        scope: GCAL_SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
      });
      return jsonResponse(200, { url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` }, origin);
    }

    if (route === '/callback' && method === 'GET') {
      let msg = 'google_auth_error';
      let detail = qs.error || '';
      if (!qs.error && qs.code) {
        if (!oauth.client_id || !oauth.client_secret) {
          detail = 'Google 클라이언트 ID와 Netlify 환경변수 GOOGLE_CLIENT_SECRET 설정을 먼저 확인하세요.';
        } else {
          const res = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              client_id: oauth.client_id,
              client_secret: oauth.client_secret,
              code: qs.code,
              redirect_uri: oauth.redirect_uri,
              grant_type: 'authorization_code',
            }),
          });
          const payload = await res.json().catch(() => ({}));
          if (res.ok && payload.access_token) {
            try {
              await saveTokens(payload);
              msg = 'google_auth_success';
            } catch (saveError) {
              console.error('Google token save failed', saveError.message);
              detail = 'Google 토큰 저장에 실패했습니다. 서버 설정을 확인하세요.';
            }
          } else {
            console.error('Google token exchange failed', res.status, payload.error || '');
            detail = 'Google 인증에 실패했습니다. 서버 로그를 확인하세요.';
          }
        }
      }
      const safe = String(detail).replace(/[<>&\\'"]/g, '');
      const postMessageScript = [...ALLOWED_ORIGINS]
        .map(o => `window.opener&&window.opener.postMessage("${msg}","${o}");`)
        .join('');
      return htmlResponse(
        `<html><body style="font-family:sans-serif;padding:24px">${msg === 'google_auth_success' ? '로그인되었습니다. 창을 닫아도 됩니다.' : '로그인에 실패했습니다.' + (safe ? `<div style="margin-top:8px;color:#b4564a">${safe}</div>` : '')}<script>${postMessageScript}${msg === 'google_auth_success' ? 'window.close();' : ''}</script></body></html>`
      );
    }

    if (route === '/logout' && method === 'POST') {
      await deleteTokens();
      return jsonResponse(200, { ok: true }, origin);
    }

    const accessToken = await getAccessToken(oauth);
    if (!accessToken) return jsonResponse(401, { error: 'Not authenticated' }, origin);

    if (route === '/calendars' && method === 'GET') {
      // scope auth/calendar(전체 권한)면 calendarList 조회가 가능하다.
      const result = await gcalRequest('GET', '/users/me/calendarList?maxResults=250', accessToken);
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 목록 조회에 실패했습니다.' }, origin); }
      const calendars = (result.json.items || [])
        .filter(c => c.id && !c.deleted)
        .map(c => ({
          id: c.id,
          summary: c.summaryOverride || c.summary || c.id,
          primary: Boolean(c.primary),
          backgroundColor: c.backgroundColor || null,
          accessRole: c.accessRole || 'reader',
          selected: Boolean(c.selected),
        }))
        .sort((a, b) => (b.primary - a.primary) || a.summary.localeCompare(b.summary));
      return jsonResponse(200, calendars, origin);
    }

    if (route === '/events' && method === 'GET') {
      const now = new Date();
      const timeMin = new Date(now.getTime() - 30 * 86400000).toISOString();
      const timeMax = new Date(now.getTime() + 90 * 86400000).toISOString();
      // calendarIds=a,b 로 여러 캘린더를 합쳐 조회한다. 없으면 기본 캘린더만.
      // 색상/이름 표기를 위해 목록을 한 번 조회해 메타를 붙인다(실패해도 일정은 반환).
      const requested = String(qs.calendarIds || 'primary').split(',').map(s => s.trim()).filter(Boolean);
      const calendarIds = [...new Set(requested)].slice(0, 20);
      let calendarMeta = {};
      if (calendarIds.some(id => id !== 'primary')) {
        const list = await gcalRequest('GET', '/users/me/calendarList?maxResults=250', accessToken);
        if (list.ok) {
          calendarMeta = Object.fromEntries((list.json.items || []).map(c => [c.id, {
            id: c.id, summary: c.summaryOverride || c.summary || c.id,
            backgroundColor: c.backgroundColor || null,
          }]));
        }
      }
      const merged = [];
      for (const calendarId of calendarIds) {
        const path = `/calendars/${encodeURIComponent(calendarId)}/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime&maxResults=250`;
        const result = await gcalRequest('GET', path, accessToken);
        if (!result.ok) {
          // 한 캘린더가 실패해도 나머지는 보여준다. 전부 실패하면 첫 오류를 반환한다.
          console.error('Google Calendar API error', calendarId, result.status, result.json);
          if (calendarIds.length === 1) return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin);
          continue;
        }
        const meta = calendarMeta[calendarId] || { id: calendarId };
        merged.push(...(result.json.items || []).map(ev => gcalToApp(ev, meta)));
      }
      merged.sort((a, b) => `${a.date} ${a.time || ''}`.localeCompare(`${b.date} ${b.time || ''}`));
      return jsonResponse(200, merged, origin);
    }

    const data = event.body ? JSON.parse(event.body) : {};
    // 저장/수정/삭제 대상 캘린더. 본문 calendarId 또는 ?calendarId= 로 받는다.
    const targetCalendarId = String(data.calendarId || qs.calendarId || 'primary');
    const targetMeta = { id: targetCalendarId, summary: data.calendarName || null, backgroundColor: data.calendarColor || null };
    if (route === '/events' && method === 'POST') {
      const result = await gcalRequest('POST', `/calendars/${encodeURIComponent(targetCalendarId)}/events`, accessToken, appToGcal(data));
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(201, gcalToApp(result.json, targetMeta), origin);
    }

    const match = /^\/events\/(.+)$/.exec(route);
    if (match && method === 'GET') {
      const gid = decodeURIComponent(match[1]);
      const result = await gcalRequest('GET', `/calendars/${encodeURIComponent(targetCalendarId)}/events/${encodeURIComponent(gid)}`, accessToken);
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, gcalToApp(result.json, targetMeta), origin);
    }
    if (match && method === 'PUT') {
      const gid = decodeURIComponent(match[1]);
      const result = await gcalRequest('PUT', `/calendars/${encodeURIComponent(targetCalendarId)}/events/${encodeURIComponent(gid)}`, accessToken, appToGcal(data));
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, gcalToApp(result.json, targetMeta), origin);
    }
    if (match && method === 'DELETE') {
      const gid = decodeURIComponent(match[1]);
      const result = await gcalRequest('DELETE', `/calendars/${encodeURIComponent(targetCalendarId)}/events/${encodeURIComponent(gid)}`, accessToken);
      if (!result.ok && result.status !== 204) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, { ok: true }, origin);
    }

    return jsonResponse(404, { error: 'Not found' }, origin);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error('gcal config error', error.message);
      return jsonResponse(503, { error: error.message }, origin);
    }
    console.error('gcal handler error', error);
    return jsonResponse(500, { error: '서버 오류가 발생했습니다.' }, origin);
  }
};

// 테스트에서 owner 캐시를 비우기 위한 내부 헬퍼
exports._resetOwnerCache = function () { ownerCache = null; };
