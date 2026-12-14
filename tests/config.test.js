const test = require('node:test');
const assert = require('node:assert/strict');

const { handler } = require('../netlify/functions/config');

const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_KEY'];

function netlifyEvent(method = 'GET', origin = 'https://yimschedulers.netlify.app') {
  return {
    path: '/.netlify/functions/config',
    httpMethod: method,
    headers: { origin },
    queryStringParameters: {},
    body: null,
  };
}

// 각 테스트마다 환경변수를 격리한다.
function setup(t, env = {}) {
  const original = {};
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
}

test('환경변수가 설정되어 있으면 supabaseUrl/supabaseKey를 반환한다', async (t) => {
  setup(t, {
    SUPABASE_URL: 'https://example.supabase.co/',
    SUPABASE_KEY: 'test-anon-key',
  });

  const res = await handler(netlifyEvent());

  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), {
    supabaseUrl: 'https://example.supabase.co',
    supabaseKey: 'test-anon-key',
  });
  assert.equal(
    res.headers['Access-Control-Allow-Origin'],
    'https://yimschedulers.netlify.app',
  );
});

test('환경변수가 없으면 503 일반 오류를 반환한다', async (t) => {
  setup(t, {});

  const res = await handler(netlifyEvent());

  assert.equal(res.statusCode, 503);
  const body = JSON.parse(res.body);
  assert.ok(body.error);
  assert.equal(body.supabaseUrl, undefined);
  assert.equal(body.supabaseKey, undefined);
});

test('하나만 설정되어 있어도 503을 반환한다', async (t) => {
  setup(t, { SUPABASE_URL: 'https://example.supabase.co' });

  const res = await handler(netlifyEvent());

  assert.equal(res.statusCode, 503);
});

test('GET이 아닌 메서드는 405를 반환한다', async (t) => {
  setup(t, {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_KEY: 'test-anon-key',
  });

  const res = await handler(netlifyEvent('POST'));

  assert.equal(res.statusCode, 405);
});
