const test = require('node:test');
const assert = require('node:assert/strict');

const { handler, _resetOwnerCache } = require('../netlify/functions/gcal');

const TOKEN = 'test-app-token';
const ENV_KEYS = [
  'APP_PROXY_TOKEN', 'ICLOUD_PROXY_TOKEN', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_ID',
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'APP_OWNER_EMAIL', 'GOOGLE_REDIRECT_URI',
];
const SERVICE_ENV = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
};
const OWNER_ID = '11111111-2222-3333-4444-555555555555';
function adminUsersResponse() {
  return jsonResponse({ users: [{ id: OWNER_ID, email: 'yim.hongbin@gmail.com' }] });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function installFetchMock(responses) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected fetch: ${options.method || 'GET'} ${url}`);
    return response;
  };
  return calls;
}

function netlifyEvent(path, method, { token, body } = {}) {
  const headers = { origin: 'https://hbyim.github.io' };
  if (token !== undefined) headers['x-app-token'] = token;
  return {
    path,
    httpMethod: method,
    headers,
    queryStringParameters: {},
    body: body === undefined ? null : JSON.stringify(body),
  };
}

// 각 테스트마다 환경변수와 fetch를 격리한다.
function setup(t, env = {}) {
  _resetOwnerCache();
  const originalFetch = global.fetch;
  const originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => {
    global.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
}

test('앱 토큰 환경변수가 없으면 503을 반환한다', async t => {
  setup(t, {});
  const calls = installFetchMock([]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 503);
  assert.match(JSON.parse(result.body).error, /APP_PROXY_TOKEN/);
  assert.equal(calls.length, 0);
});

test('토큰이 없거나 틀리면 401을 반환한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN });
  const calls = installFetchMock([]);

  const noToken = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET'));
  assert.equal(noToken.statusCode, 401);

  const wrongToken = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: 'wrong-token' }));
  assert.equal(wrongToken.statusCode, 401);

  const wrongLength = await handler(netlifyEvent('/.netlify/functions/gcal/events', 'DELETE', { token: 'x' }));
  assert.equal(wrongLength.statusCode, 401);

  assert.equal(calls.length, 0);
});

test('올바른 토큰으로 /status가 oauth_tokens를 service role로 조회한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  const calls = installFetchMock([
    adminUsersResponse(),
    jsonResponse([{ access_token: 'access-1', refresh_token: 'refresh-1', expires_at: null }]),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { authenticated: true });

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/auth\/v1\/admin\/users/);
  assert.match(calls[1].url, /\/rest\/v1\/oauth_tokens\?/);
  assert.match(calls[1].url, new RegExp(`user_id=eq\\.${OWNER_ID}`));
  assert.match(calls[1].url, /provider=eq\.google/);
  for (const call of calls) {
    assert.equal(call.options.headers.apikey, 'service-role-key');
    assert.equal(call.options.headers.Authorization, 'Bearer service-role-key');
    assert.doesNotMatch(call.url, /settings/);
  }
});

test('SUPABASE_SERVICE_ROLE_KEY가 없으면 settings로 폴백하지 않고 503을 반환한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, SUPABASE_URL: 'https://example.supabase.co' });
  const calls = installFetchMock([]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 503);
  assert.match(JSON.parse(result.body).error, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.equal(calls.length, 0);
});

test('APP_PROXY_TOKEN이 없으면 ICLOUD_PROXY_TOKEN을 재사용한다', async t => {
  setup(t, { ICLOUD_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  installFetchMock([adminUsersResponse(), jsonResponse([])]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { authenticated: false });
});

test('POST /oauth는 DB에 저장하지 않고 환경변수 값만 반환한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_ID: 'client-123', GOOGLE_CLIENT_SECRET: 'env-secret' });
  const calls = installFetchMock([]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/oauth', 'POST', {
    token: TOKEN,
    body: {
      client_id: 'client-123',
      client_secret: 'should-not-be-stored',
      redirect_uri: 'https://yimschedulers.netlify.app/.netlify/functions/gcal/callback',
    },
  }));
  assert.equal(result.statusCode, 200);
  const payload = JSON.parse(result.body);
  assert.equal(payload.configured, true);
  assert.equal(payload.secret_configured, true);
  assert.equal(payload.client_id, 'client-123');
  assert.equal(calls.length, 0); // settings/oauth_tokens 어디에도 쓰지 않는다
});

test('GOOGLE_CLIENT_ID 환경변수가 없으면 POST /oauth가 503을 반환한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_SECRET: 'env-secret' });
  const calls = installFetchMock([]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/oauth', 'POST', {
    token: TOKEN,
    body: { client_id: 'client-123' },
  }));
  assert.equal(result.statusCode, 503);
  assert.match(JSON.parse(result.body).error, /GOOGLE_CLIENT_ID/);
  assert.equal(calls.length, 0);
});

test('GOOGLE_CLIENT_SECRET 환경변수가 없으면 configured가 false다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_ID: 'client-123' });
  const calls = installFetchMock([]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/oauth', 'POST', {
    token: TOKEN,
    body: { client_id: 'client-123' },
  }));
  assert.equal(result.statusCode, 200);
  const payload = JSON.parse(result.body);
  assert.equal(payload.configured, false);
  assert.equal(payload.secret_configured, false);
  assert.equal(calls.length, 0);
});

test('OAuth 콜백은 토큰 없이 접근 가능하고 postMessage 대상이 허용 origin으로 제한된다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN });
  installFetchMock([]); // loadOauth는 환경변수만 읽어 fetch가 없다
  const event = netlifyEvent('/.netlify/functions/gcal/callback', 'GET');
  event.queryStringParameters = { error: 'access_denied' };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.match(result.body, /postMessage\("google_auth_error","https:\/\/hbyim\.github\.io"\)/);
  assert.match(result.body, /postMessage\("google_auth_error","https:\/\/yimschedulers\.netlify\.app"\)/);
  assert.doesNotMatch(result.body, /postMessage\("[^"]*","\*"\)/);
});

test('OAuth 콜백 성공 시 토큰을 oauth_tokens에 upsert하고 만료 시각을 저장한다', async t => {
  setup(t, {
    APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_ID: 'client-123', GOOGLE_CLIENT_SECRET: 'env-secret',
    ...SERVICE_ENV,
  });
  const calls = installFetchMock([
    jsonResponse({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 }), // Google token exchange
    adminUsersResponse(),
    jsonResponse([]), // readTokens: 기존 행 없음
    jsonResponse([], 201), // upsert
  ]);
  const event = netlifyEvent('/.netlify/functions/gcal/callback', 'GET');
  event.queryStringParameters = { code: 'auth-code' };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.match(result.body, /google_auth_success/);

  const upsert = calls[3];
  assert.match(upsert.url, /\/rest\/v1\/oauth_tokens\?on_conflict=user_id,provider/);
  assert.equal(upsert.options.method, 'POST');
  assert.equal(upsert.options.headers.apikey, 'service-role-key');
  const body = JSON.parse(upsert.options.body);
  assert.equal(body.user_id, OWNER_ID);
  assert.equal(body.provider, 'google');
  assert.equal(body.access_token, 'access-new');
  assert.equal(body.refresh_token, 'refresh-new');
  assert.ok(Date.parse(body.expires_at) > Date.now());
  for (const call of calls) assert.doesNotMatch(call.url, /\/settings/);
});

test('로그아웃은 oauth_tokens 행을 삭제한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  const calls = installFetchMock([
    adminUsersResponse(),
    new Response(null, { status: 204 }),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/logout', 'POST', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.match(calls[1].url, /\/rest\/v1\/oauth_tokens\?/);
  assert.equal(calls[1].options.method, 'DELETE');
  assert.equal(calls[1].options.headers.Authorization, 'Bearer service-role-key');
});

test('만료된 access_token은 refresh 후 oauth_tokens에 다시 저장한다', async t => {
  setup(t, {
    APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_ID: 'client-123', GOOGLE_CLIENT_SECRET: 'env-secret',
    ...SERVICE_ENV,
  });
  const calls = installFetchMock([
    adminUsersResponse(),
    jsonResponse([{ access_token: 'access-old', refresh_token: 'refresh-1', expires_at: new Date(Date.now() - 1000).toISOString() }]),
    jsonResponse({ access_token: 'access-refreshed', expires_in: 3600 }), // Google refresh (refresh_token 없음)
    jsonResponse([{ access_token: 'access-old', refresh_token: 'refresh-1', expires_at: null }]), // saveTokens readTokens
    jsonResponse([], 201), // upsert
    jsonResponse({ items: [] }), // Google Calendar events
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/events', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), []);

  const upsertBody = JSON.parse(calls[4].options.body);
  assert.equal(upsertBody.access_token, 'access-refreshed');
  assert.equal(upsertBody.refresh_token, 'refresh-1'); // 기존 refresh_token 유지
  assert.ok(Date.parse(upsertBody.expires_at) > Date.now());
  assert.equal(calls[5].options.headers.Authorization, 'Bearer access-refreshed');
});

test('GET /calendars가 캘린더 목록을 반환한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  const calls = installFetchMock([
    adminUsersResponse(),
    jsonResponse([{ access_token: 'access-1', refresh_token: 'refresh-1', expires_at: new Date(Date.now() + 3600000).toISOString() }]),
    jsonResponse({ items: [
      { id: 'work@example.com', summary: '업무', backgroundColor: '#d50000', accessRole: 'owner', selected: true },
      { id: 'me@example.com', summary: '내 캘린더', primary: true, backgroundColor: '#039be5', accessRole: 'owner', selected: true },
      { id: 'holiday@group.v.calendar.google.com', summary: '대한민국의 휴일', backgroundColor: '#0b8043', accessRole: 'reader' },
    ] }),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/calendars', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  const calendars = JSON.parse(result.body);
  assert.equal(calendars[0].primary, true); // 기본 캘린더가 먼저
  assert.equal(calendars.length, 3);
  assert.equal(calendars.find(c => c.summary.includes('휴일')).accessRole, 'reader');
  assert.match(calls[2].url, /\/users\/me\/calendarList/);
});

test('GET /events?calendarIds로 여러 캘린더를 합치고 색상·이름을 붙인다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  const ev = (id, title, dateTime) => ({
    id, summary: title,
    start: { dateTime }, end: { dateTime },
  });
  const calls = installFetchMock([
    adminUsersResponse(),
    jsonResponse([{ access_token: 'access-1', refresh_token: 'refresh-1', expires_at: new Date(Date.now() + 3600000).toISOString() }]),
    jsonResponse({ items: [
      { id: 'me@example.com', summary: '내 캘린더', primary: true, backgroundColor: '#039be5', accessRole: 'owner' },
      { id: 'work@example.com', summary: '업무', backgroundColor: '#d50000', accessRole: 'writer' },
    ] }),
    jsonResponse({ items: [ev('a1', '기본 일정', '2026-12-22T10:00:00+09:00')] }),
    jsonResponse({ items: [ev('b1', '업무 일정', '2026-12-22T09:00:00+09:00')] }),
  ]);
  const event = netlifyEvent('/.netlify/functions/gcal/events', 'GET', { token: TOKEN });
  event.queryStringParameters = { calendarIds: 'primary,work@example.com' };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  const events = JSON.parse(result.body);
  assert.equal(events.length, 2);
  assert.equal(events[0].title, '업무 일정'); // 시간순 정렬
  assert.equal(events[0].calendarId, 'work@example.com');
  assert.equal(events[0].calendarName, '업무');
  assert.equal(events[0].calendarColor, '#d50000');
  assert.equal(events[0].id, 'gcal_work@example.com::b1');
  assert.equal(events[1].id, 'gcal_a1'); // 기본 캘린더는 기존 ID 유지
  assert.match(calls[4].url, /calendars\/work%40example\.com\/events/);
});

test('POST /events가 지정한 캘린더에 저장한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, ...SERVICE_ENV });
  const calls = installFetchMock([
    adminUsersResponse(),
    jsonResponse([{ access_token: 'access-1', refresh_token: 'refresh-1', expires_at: new Date(Date.now() + 3600000).toISOString() }]),
    jsonResponse({
      id: 'new1', summary: '회의',
      start: { dateTime: '2026-12-22T10:00:00+09:00' },
      end: { dateTime: '2026-12-22T11:00:00+09:00' },
    }, 201),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/events', 'POST', {
    token: TOKEN,
    body: {
      title: '회의', date: '2026-12-22', time: '10:00', endTime: '11:00',
      calendarId: 'work@example.com', calendarName: '업무', calendarColor: '#d50000',
    },
  }));
  assert.equal(result.statusCode, 201);
  const saved = JSON.parse(result.body);
  assert.equal(saved.calendarId, 'work@example.com');
  assert.equal(saved.id, 'gcal_work@example.com::new1');
  assert.match(calls[2].url, /calendars\/work%40example\.com\/events$/);
});
