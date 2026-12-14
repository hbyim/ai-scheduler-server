const test = require('node:test');
const assert = require('node:assert/strict');

const { handler } = require('../netlify/functions/gcal');

const TOKEN = 'test-app-token';
const ENV_KEYS = ['APP_PROXY_TOKEN', 'ICLOUD_PROXY_TOKEN', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_ID'];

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

test('올바른 토큰으로 /status가 동작한다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN });
  installFetchMock([
    jsonResponse([{ value: JSON.stringify({ refresh_token: 'refresh-1' }) }]),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { authenticated: true });
});

test('APP_PROXY_TOKEN이 없으면 ICLOUD_PROXY_TOKEN을 재사용한다', async t => {
  setup(t, { ICLOUD_PROXY_TOKEN: TOKEN });
  installFetchMock([jsonResponse([])]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/status', 'GET', { token: TOKEN }));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(JSON.parse(result.body), { authenticated: false });
});

test('POST /oauth는 client_secret을 DB에 저장하지 않는다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN, GOOGLE_CLIENT_SECRET: 'env-secret' });
  const calls = installFetchMock([
    jsonResponse([]), // loadOauth: settingGet('google_oauth')
    jsonResponse([], 201), // settingSet('google_oauth')
  ]);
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

  assert.equal(calls.length, 2);
  const storedBody = calls[1].options.body;
  assert.doesNotMatch(storedBody, /should-not-be-stored/);
  assert.doesNotMatch(storedBody, /client_secret/);
  const stored = JSON.parse(JSON.parse(storedBody).value);
  assert.deepEqual(Object.keys(stored).sort(), ['client_id', 'redirect_uri']);
  assert.equal(stored.client_id, 'client-123');
});

test('GOOGLE_CLIENT_SECRET 환경변수가 없으면 configured가 false다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN });
  installFetchMock([
    jsonResponse([]),
    jsonResponse([], 201),
  ]);
  const result = await handler(netlifyEvent('/.netlify/functions/gcal/oauth', 'POST', {
    token: TOKEN,
    body: { client_id: 'client-123' },
  }));
  assert.equal(result.statusCode, 200);
  const payload = JSON.parse(result.body);
  assert.equal(payload.configured, false);
  assert.equal(payload.secret_configured, false);
});

test('OAuth 콜백은 토큰 없이 접근 가능하고 postMessage 대상이 허용 origin으로 제한된다', async t => {
  setup(t, { APP_PROXY_TOKEN: TOKEN });
  installFetchMock([jsonResponse([])]); // loadOauth: settingGet('google_oauth')
  const event = netlifyEvent('/.netlify/functions/gcal/callback', 'GET');
  event.queryStringParameters = { error: 'access_denied' };
  const result = await handler(event);
  assert.equal(result.statusCode, 200);
  assert.match(result.body, /postMessage\("google_auth_error","https:\/\/hbyim\.github\.io"\)/);
  assert.match(result.body, /postMessage\("google_auth_error","https:\/\/yimschedulers\.netlify\.app"\)/);
  assert.doesNotMatch(result.body, /postMessage\("[^"]*","\*"\)/);
});
