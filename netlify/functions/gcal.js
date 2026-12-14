const { timingSafeEqual } = require('node:crypto');

const TIMEZONE = 'Asia/Seoul';
const GCAL_API = 'https://www.googleapis.com/calendar/v3';
const GCAL_SCOPE = 'https://www.googleapis.com/auth/calendar';
const ALLOWED_ORIGINS = new Set([
  'https://hbyim.github.io',
  'https://yimschedulers.netlify.app',
]);

const SB_URL = (process.env.SUPABASE_URL || 'https://hgnltcwzufcvzxwqgsfy.supabase.co').replace(/\/$/, '');
const SB_KEY = process.env.SUPABASE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imhnbmx0Y3d6dWZjdnp4d3Fnc2Z5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NjM4MTksImV4cCI6MjA5NTMzOTgxOX0.E-ZvXk2y19vaCxZkJmuH4bJ7diA1C7OYMQgpOIZqkOI';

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

function sbHeaders(prefer = 'return=representation') {
  return {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    Prefer: prefer,
  };
}

async function settingGet(key) {
  const res = await fetch(`${SB_URL}/rest/v1/settings?key=eq.${encodeURIComponent(key)}&select=value`, {
    headers: sbHeaders(),
  });
  if (!res.ok) return null;
  const rows = await res.json();
  return rows[0]?.value || null;
}

async function settingSet(key, value) {
  await fetch(`${SB_URL}/rest/v1/settings`, {
    method: 'POST',
    headers: sbHeaders('resolution=merge-duplicates,return=minimal'),
    body: JSON.stringify({ key, value }),
  });
}

async function settingDel(key) {
  await fetch(`${SB_URL}/rest/v1/settings?key=eq.${encodeURIComponent(key)}`, {
    method: 'DELETE',
    headers: sbHeaders('return=minimal'),
  });
}

const DEFAULT_REDIRECT = 'https://yimschedulers.netlify.app/.netlify/functions/gcal/callback';

function parseStored(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

async function loadOauth() {
  const stored = parseStored(await settingGet('google_oauth'));
  return {
    // 환경변수가 있으면 우선한다. DB에 옛 클라이언트 ID가 남아 있어도
    // 새 프로젝트의 ID/secret 쌍이 어긋나지 않게 하기 위함이다.
    client_id: String(process.env.GOOGLE_CLIENT_ID || stored.client_id || '').trim(),
    // 보안: client secret은 환경변수에서만 읽는다. DB(settings)에 저장된
    // 기존 secret 폴백은 제거했다. 따라서 Netlify 환경변수
    // GOOGLE_CLIENT_SECRET가 설정되어 있지 않으면 Google 연동이 끊긴다.
    // 배포 전에 반드시 환경변수를 먼저 설정할 것.
    client_secret: String(process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    redirect_uri: String(stored.redirect_uri || process.env.GOOGLE_REDIRECT_URI || DEFAULT_REDIRECT).trim(),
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

function gcalToApp(ev) {
  const start = ev.start || {};
  const end = ev.end || {};
  let date = '';
  let time = null;
  let endTime = null;
  if (start.dateTime) {
    const dt = new Date(start.dateTime);
    date = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
    time = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  } else {
    date = start.date || '';
  }
  let endDate = null;
  if (end.dateTime) {
    const dt = new Date(end.dateTime);
    endTime = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
    endDate = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  } else if (end.date) {
    // 종일 일정의 end.date는 배타적(다음 날)이므로 하루를 뺀다.
    endDate = shiftDate(end.date, -1);
  }
  if (!endDate || endDate <= date) endDate = null;
  return {
    id: `gcal_${ev.id}`,
    gcalId: ev.id,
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
  return body;
}

async function readTokens() {
  const raw = await settingGet('google_tokens');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function saveTokens(tokens) {
  const current = (await readTokens()) || {};
  await settingSet('google_tokens', JSON.stringify({
    access_token: tokens.access_token || current.access_token,
    refresh_token: tokens.refresh_token || current.refresh_token,
  }));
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
      // 보안: client_secret은 요청에 포함되어 있어도 무시하고 DB에 저장하지 않는다.
      // secret은 Netlify 환경변수 GOOGLE_CLIENT_SECRET로만 설정한다.
      const next = {
        client_id: String(data.client_id || oauth.client_id || '').trim(),
        redirect_uri: String(data.redirect_uri || oauth.redirect_uri || DEFAULT_REDIRECT).trim(),
      };
      if (!next.client_id) {
        return jsonResponse(400, { error: '클라이언트 ID가 필요합니다.' }, origin);
      }
      await settingSet('google_oauth', JSON.stringify(next));
      return jsonResponse(200, {
        ok: true,
        configured: Boolean(next.client_id && oauth.client_secret),
        secret_configured: Boolean(oauth.client_secret),
        client_id: next.client_id,
        redirect_uri: next.redirect_uri,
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
            await saveTokens(payload);
            msg = 'google_auth_success';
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
      await settingDel('google_tokens');
      return jsonResponse(200, { ok: true }, origin);
    }

    const accessToken = await getAccessToken(oauth);
    if (!accessToken) return jsonResponse(401, { error: 'Not authenticated' }, origin);

    if (route === '/events' && method === 'GET') {
      const now = new Date();
      const timeMin = new Date(now.getTime() - 30 * 86400000).toISOString();
      const timeMax = new Date(now.getTime() + 90 * 86400000).toISOString();
      const path = `/calendars/primary/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&singleEvents=true&orderBy=startTime&maxResults=250`;
      const result = await gcalRequest('GET', path, accessToken);
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, (result.json.items || []).map(gcalToApp), origin);
    }

    const data = event.body ? JSON.parse(event.body) : {};
    if (route === '/events' && method === 'POST') {
      const result = await gcalRequest('POST', '/calendars/primary/events', accessToken, appToGcal(data));
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(201, gcalToApp(result.json), origin);
    }

    const match = /^\/events\/(.+)$/.exec(route);
    if (match && method === 'PUT') {
      const gid = decodeURIComponent(match[1]);
      const result = await gcalRequest('PUT', `/calendars/primary/events/${gid}`, accessToken, appToGcal(data));
      if (!result.ok) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, gcalToApp(result.json), origin);
    }
    if (match && method === 'DELETE') {
      const gid = decodeURIComponent(match[1]);
      const result = await gcalRequest('DELETE', `/calendars/primary/events/${gid}`, accessToken);
      if (!result.ok && result.status !== 204) { console.error('Google Calendar API error', result.status, result.json); return jsonResponse(result.status, { error: 'Google 캘린더 요청에 실패했습니다.' }, origin); }
      return jsonResponse(200, { ok: true }, origin);
    }

    return jsonResponse(404, { error: 'Not found' }, origin);
  } catch (error) {
    console.error('gcal handler error', error);
    return jsonResponse(500, { error: '서버 오류가 발생했습니다.' }, origin);
  }
};
