const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const ai = require('../netlify/functions/ai');
const mcp = require('../netlify/functions/mcp');

const RAW_TOKEN = 'ais_test-token';
const TOKEN_HASH = createHash('sha256').update(RAW_TOKEN, 'utf8').digest('hex');
const USER_ID = '11111111-2222-3333-4444-555555555555';
const SPACE_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const EVENT_ID = '12345678-1234-1234-1234-123456789abc';
const TASK_ID = '87654321-4321-4321-4321-cba987654321';
const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY'];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// URL 패턴으로 응답하는 fetch mock. last_used_at 갱신 PATCH는 자동 처리한다.
function installFetchMock(routes) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    const u = String(url);
    const method = options.method || 'GET';
    calls.push({ url: u, options });
    if (u.includes('/rest/v1/api_tokens') && method === 'PATCH') {
      return new Response(null, { status: 204 });
    }
    for (const route of routes) {
      if (route.method === method && u.includes(route.match)) {
        return typeof route.response === 'function'
          ? route.response(u, options)
          : jsonResponse(route.response);
      }
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };
  return calls;
}

function tokenRoute(scopes = ['read', 'write'], revokedAt = null) {
  return {
    method: 'GET',
    match: '/rest/v1/api_tokens',
    response: (url) => {
      assert.ok(url.includes(`token_hash=eq.${TOKEN_HASH}`), '해시로 조회해야 한다');
      return jsonResponse([{ id: 'token-1', user_id: USER_ID, scopes, revoked_at: revokedAt }]);
    },
  };
}
const spacesRoute = {
  method: 'GET',
  match: '/rest/v1/spaces',
  response: [{ id: SPACE_ID, legacy_id: 'personal', name: '개인', color: '#7aa2d4', sort_order: 0 }],
};

function setup(t) {
  const originalFetch = global.fetch;
  const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';
  t.after(() => {
    global.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
  });
}

function aiEvent(path, method, { token, body, qs } = {}) {
  const headers = { origin: 'https://yimschedulers.netlify.app' };
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return {
    path,
    httpMethod: method,
    headers,
    queryStringParameters: qs || {},
    body: body === undefined ? null : JSON.stringify(body),
  };
}

test('토큰이 없으면 401을 반환하고 DB를 조회하지 않는다', async (t) => {
  setup(t);
  const calls = installFetchMock([]);
  const result = await ai.handler(aiEvent('/api/ai/briefing', 'GET'));
  assert.equal(result.statusCode, 401);
  assert.equal(calls.length, 0);
});

test('틀린 토큰이면 401을 반환한다', async (t) => {
  setup(t);
  installFetchMock([{
    method: 'GET',
    match: '/rest/v1/api_tokens',
    response: [],
  }]);
  const result = await ai.handler(aiEvent('/api/ai/briefing', 'GET', { token: 'ais_wrong' }));
  assert.equal(result.statusCode, 401);
});

test('폐기된 토큰이면 401을 반환한다', async (t) => {
  setup(t);
  installFetchMock([tokenRoute(['read', 'write'], '2026-12-19T00:00:00Z')]);
  const result = await ai.handler(aiEvent('/api/ai/briefing', 'GET', { token: RAW_TOKEN }));
  assert.equal(result.statusCode, 401);
});

test('write 권한이 없는 토큰으로 생성하면 403을 반환한다', async (t) => {
  setup(t);
  installFetchMock([tokenRoute(['read'])]);
  const result = await ai.handler(aiEvent('/api/ai/events', 'POST', {
    token: RAW_TOKEN,
    body: { title: '회의', date: '2026-12-20' },
  }));
  assert.equal(result.statusCode, 403);
});

test('briefing이 Asia/Seoul 기준으로 변환해 반환한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'GET',
      match: '/rest/v1/app_events',
      response: [{
        id: EVENT_ID, space_id: SPACE_ID, title: '오후 회의', location: null, note: null,
        // 2026-12-20 14:30 KST = 05:30 UTC
        starts_at: '2026-12-20T05:30:00.000Z', ends_at: '2026-12-20T06:30:00.000Z',
        all_day: false, priority: 'high', completed: false, source: 'gcal', source_id: 'g1',
      }],
    },
    {
      method: 'GET',
      match: '/rest/v1/tasks',
      response: [{
        id: TASK_ID, space_id: null, title: '보고서', note: null, status: 'inbox',
        priority: 'mid', deadline: null, completed_at: null, created_at: '2026-12-19T00:00:00Z',
      }],
    },
    {
      method: 'GET',
      match: '/rest/v1/notes',
      response: [{ id: 'n1', space_id: null, title: '메모', body: '본문', created_at: '2026-12-19T00:00:00Z' }],
    },
  ]);
  const result = await ai.handler(aiEvent('/api/ai/briefing', 'GET', {
    token: RAW_TOKEN, qs: { date: '2026-12-20' },
  }));
  assert.equal(result.statusCode, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.date, '2026-12-20');
  assert.equal(body.events[0].date, '2026-12-20');
  assert.equal(body.events[0].time, '14:30');
  assert.equal(body.events[0].endTime, '15:30');
  assert.equal(body.events[0].source, 'gcal');
  assert.equal(body.events[0].spaceName, '개인');
  assert.equal(body.inboxTasks[0].title, '보고서');
  assert.equal(body.notes[0].title, '메모');
  assert.equal(body.spaces[0].name, '개인');
  // last_used_at 갱신이 일어났는지 확인
  assert.ok(calls.some((c) => c.url.includes('/rest/v1/api_tokens') && c.options.method === 'PATCH'));
});

test('일정 생성이 KST를 UTC로 변환해 저장한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'POST',
      match: '/rest/v1/app_events',
      response: (url, options) => {
        const row = JSON.parse(options.body);
        return jsonResponse([{ ...row, id: EVENT_ID }], 201);
      },
    },
  ]);
  const result = await ai.handler(aiEvent('/api/ai/events', 'POST', {
    token: RAW_TOKEN,
    body: { title: '점심 약속', date: '2026-12-21', time: '12:00', endTime: '13:00', spaceName: '개인' },
  }));
  assert.equal(result.statusCode, 201);
  const post = calls.find((c) => c.options.method === 'POST');
  const row = JSON.parse(post.options.body);
  assert.equal(row.user_id, USER_ID);
  assert.equal(row.space_id, SPACE_ID);
  assert.equal(row.starts_at, '2026-12-21T03:00:00.000Z');
  assert.equal(row.ends_at, '2026-12-21T04:00:00.000Z');
  assert.equal(row.source, 'local');
  const body = JSON.parse(result.body);
  assert.equal(body.time, '12:00');
  assert.equal(body.spaceName, '개인');
});

test('일정 부분 수정이 기존 값을 유지하고 completed를 반영한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    {
      method: 'GET',
      match: '/rest/v1/app_events',
      response: [{
        id: EVENT_ID, space_id: SPACE_ID, title: '회의', location: null, note: null,
        starts_at: '2026-12-20T05:30:00.000Z', ends_at: '2026-12-20T06:30:00.000Z',
        all_day: false, priority: 'mid', completed: false, source: 'local', source_id: null,
      }],
    },
    spacesRoute,
    {
      method: 'PATCH',
      match: '/rest/v1/app_events',
      response: (url, options) => {
        const row = JSON.parse(options.body);
        return jsonResponse([{ ...row, id: EVENT_ID, source: 'local' }]);
      },
    },
  ]);
  const result = await ai.handler(aiEvent(`/api/ai/events/${EVENT_ID}`, 'PATCH', {
    token: RAW_TOKEN,
    body: { completed: true },
  }));
  assert.equal(result.statusCode, 200);
  const patch = calls.find((c) => c.url.includes('/rest/v1/app_events') && c.options.method === 'PATCH');
  const row = JSON.parse(patch.options.body);
  assert.equal(row.title, '회의');
  assert.equal(row.completed, true);
  assert.equal(row.starts_at, '2026-12-20T05:30:00.000Z');
  assert.equal(JSON.parse(result.body).completed, true);
});

test('외부 캘린더 일정은 삭제할 수 없다', async (t) => {
  setup(t);
  installFetchMock([
    tokenRoute(),
    {
      method: 'GET',
      match: '/rest/v1/app_events',
      response: [{
        id: EVENT_ID, space_id: null, title: '구글 일정', location: null, note: null,
        starts_at: '2026-12-20T05:30:00.000Z', ends_at: '2026-12-20T06:30:00.000Z',
        all_day: false, priority: 'mid', completed: false, source: 'gcal', source_id: 'g1',
      }],
    },
  ]);
  const result = await ai.handler(aiEvent(`/api/ai/events/${EVENT_ID}`, 'DELETE', { token: RAW_TOKEN }));
  assert.equal(result.statusCode, 403);
});

test('로컬 일정 삭제가 동작한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    {
      method: 'GET',
      match: '/rest/v1/app_events',
      response: [{
        id: EVENT_ID, space_id: null, title: '로컬 일정', location: null, note: null,
        starts_at: '2026-12-20T05:30:00.000Z', ends_at: '2026-12-20T06:30:00.000Z',
        all_day: false, priority: 'mid', completed: false, source: 'local', source_id: null,
      }],
    },
    {
      method: 'DELETE',
      match: '/rest/v1/app_events',
      response: () => new Response(null, { status: 204 }),
    },
  ]);
  const result = await ai.handler(aiEvent(`/api/ai/events/${EVENT_ID}`, 'DELETE', { token: RAW_TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.ok(calls.some((c) => c.options.method === 'DELETE' && c.url.includes(`user_id=eq.${USER_ID}`)));
});

test('할 일 추가 시 legacy_id를 채워 앱 Inbox에 보이게 한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'POST',
      match: '/rest/v1/tasks',
      response: (url, options) => jsonResponse([JSON.parse(options.body)], 201),
    },
  ]);
  const result = await ai.handler(aiEvent('/api/ai/tasks', 'POST', {
    token: RAW_TOKEN,
    body: { title: '우유 사기' },
  }));
  assert.equal(result.statusCode, 201);
  const post = calls.find((c) => c.options.method === 'POST');
  const row = JSON.parse(post.options.body);
  assert.equal(row.status, 'inbox');
  assert.ok(row.legacy_id.startsWith('inbox:'));
});

test('할 일 완료가 status와 completed_at을 바꾼다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    {
      method: 'GET',
      match: '/rest/v1/tasks',
      response: [{
        id: TASK_ID, space_id: null, title: '보고서', note: null, status: 'inbox',
        priority: 'mid', deadline: null, completed_at: null, created_at: '2026-12-19T00:00:00Z',
      }],
    },
    {
      method: 'PATCH',
      match: '/rest/v1/tasks',
      response: (url, options) => jsonResponse([{
        id: TASK_ID, space_id: null, title: '보고서', note: null,
        ...JSON.parse(options.body), priority: 'mid', deadline: null,
        created_at: '2026-12-19T00:00:00Z',
      }]),
    },
    spacesRoute,
  ]);
  const result = await ai.handler(aiEvent(`/api/ai/tasks/${TASK_ID}`, 'PATCH', {
    token: RAW_TOKEN,
    body: { completed: true },
  }));
  assert.equal(result.statusCode, 200);
  const patch = calls.find((c) => c.url.includes('/rest/v1/tasks') && c.options.method === 'PATCH');
  const row = JSON.parse(patch.options.body);
  assert.equal(row.status, 'done');
  assert.ok(row.completed_at);
  assert.equal(JSON.parse(result.body).status, 'done');
});

function mcpEvent(payload, token) {
  const headers = {};
  if (token !== undefined) headers.authorization = `Bearer ${token}`;
  return {
    path: '/api/mcp',
    httpMethod: 'POST',
    headers,
    queryStringParameters: {},
    body: JSON.stringify(payload),
  };
}

test('MCP tools/list가 도구 목록을 반환한다', async (t) => {
  setup(t);
  installFetchMock([tokenRoute()]);
  const result = await mcp.handler(mcpEvent(
    { jsonrpc: '2.0', id: 1, method: 'tools/list' }, RAW_TOKEN,
  ));
  assert.equal(result.statusCode, 200);
  const body = JSON.parse(result.body);
  const names = body.result.tools.map((tool) => tool.name);
  assert.deepEqual(names, [
    'get_briefing', 'list_events', 'create_event', 'update_event',
    'delete_event', 'list_tasks', 'create_task', 'complete_task',
  ]);
  const deleteTool = body.result.tools.find((tool) => tool.name === 'delete_event');
  assert.match(deleteTool.description, /확인/);
});

test('MCP initialize와 ping이 동작한다', async (t) => {
  setup(t);
  installFetchMock([tokenRoute(), tokenRoute()]);
  const init = await mcp.handler(mcpEvent(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    RAW_TOKEN,
  ));
  assert.equal(JSON.parse(init.body).result.serverInfo.name, 'ai-scheduler');
  const ping = await mcp.handler(mcpEvent(
    { jsonrpc: '2.0', id: 2, method: 'ping' }, RAW_TOKEN,
  ));
  assert.deepEqual(JSON.parse(ping.body).result, {});
});

test('MCP tools/call create_event가 일정을 만든다', async (t) => {
  setup(t);
  installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'POST',
      match: '/rest/v1/app_events',
      response: (url, options) => jsonResponse([{ ...JSON.parse(options.body), id: EVENT_ID }], 201),
    },
  ]);
  const result = await mcp.handler(mcpEvent({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'create_event',
      arguments: { title: '병원', date: '2026-12-22', time: '10:00' },
    },
  }, RAW_TOKEN));
  assert.equal(result.statusCode, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.result.isError, undefined);
  const data = JSON.parse(body.result.content[0].text);
  assert.equal(data.title, '병원');
  assert.equal(data.time, '10:00');
});

test('MCP 토큰이 없으면 401을 반환한다', async (t) => {
  setup(t);
  installFetchMock([]);
  const result = await mcp.handler(mcpEvent({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.equal(result.statusCode, 401);
});

test('briefing이 반복 마스터를 그날 occurrence로 펼친다', async (t) => {
  setup(t);
  installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'GET',
      match: '/rest/v1/app_events',
      response: [{
        id: EVENT_ID, space_id: SPACE_ID, title: '주간 회의', location: null, note: null,
        // 2026-12-21(월) 10:00 KST 시작, 매주 월요일 반복
        starts_at: '2026-12-21T01:00:00.000Z', ends_at: '2026-12-21T02:00:00.000Z',
        all_day: false, priority: 'mid', completed: false, source: 'local', source_id: null,
        recurrence: { freq: 'weekly', interval: 1, byWeekday: [1], until: null, count: null, exceptions: [] },
        reminder_minutes: [10],
      }],
    },
    { method: 'GET', match: '/rest/v1/tasks', response: [] },
    { method: 'GET', match: '/rest/v1/notes', response: [] },
  ]);
  const result = await ai.handler(aiEvent('/api/ai/briefing', 'GET', {
    token: RAW_TOKEN, qs: { date: '2026-12-28' },
  }));
  assert.equal(result.statusCode, 200);
  const body = JSON.parse(result.body);
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].id, `${EVENT_ID}@2026-12-28`);
  assert.equal(body.events[0].masterId, EVENT_ID);
  assert.equal(body.events[0].isOccurrence, true);
  assert.equal(body.events[0].date, '2026-12-28');
  assert.equal(body.events[0].time, '10:00');
  assert.deepEqual(body.events[0].reminderMinutes, [10]);
});

test('일정 생성에 recurrence와 reminderMinutes를 저장한다', async (t) => {
  setup(t);
  const calls = installFetchMock([
    tokenRoute(),
    spacesRoute,
    {
      method: 'POST',
      match: '/rest/v1/app_events',
      response: (url, options) => {
        const row = JSON.parse(options.body);
        return jsonResponse([{
          id: EVENT_ID, ...row, source_id: null,
        }], 201);
      },
    },
  ]);
  const result = await ai.handler(aiEvent('/api/ai/events', 'POST', {
    token: RAW_TOKEN,
    body: {
      title: '운동', date: '2026-12-21', time: '07:00',
      recurrence: { freq: 'weekly', byWeekday: [1, 3, 5] },
      reminderMinutes: [30, 0],
    },
  }));
  assert.equal(result.statusCode, 201);
  const post = calls.find((c) => c.url.includes('/rest/v1/app_events') && c.options.method === 'POST');
  const row = JSON.parse(post.options.body);
  assert.deepEqual(row.recurrence, {
    freq: 'weekly', interval: 1, byWeekday: [1, 3, 5], until: null, count: null, exceptions: [],
  });
  assert.deepEqual(row.reminder_minutes, [0, 30]);
  const body = JSON.parse(result.body);
  assert.deepEqual(body.reminderMinutes, [0, 30]);
});

test('occurrence id로 수정하면 400으로 안내한다', async (t) => {
  setup(t);
  installFetchMock([tokenRoute()]);
  const result = await ai.handler(aiEvent(`/api/ai/events/${EVENT_ID}@2026-12-28`, 'PATCH', {
    token: RAW_TOKEN, body: { completed: true },
  }));
  assert.equal(result.statusCode, 400);
  assert.match(JSON.parse(result.body).error, /masterId/);
});
