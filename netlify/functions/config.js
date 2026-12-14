// GET /api/config — 프론트엔드가 사용할 Supabase 연결 정보를 반환한다.
//
// Phase 1 구조 통일: 기존 Python 함수(netlify/functions/api.py)의 /config를
// JS 함수로 대체한다. Python 함수 경로는 폐기 예정이라 /api/* catch-all
// 리다이렉트도 함께 제거했다(netlify.toml 참고).
//
// anon 키는 RLS 정책 아래에서 공개 가능한 키라 브라우저에 전달해도 되지만,
// service role 키 같은 비밀값은 절대 여기서 반환하지 않는다.
// 값은 Netlify 환경변수 SUPABASE_URL / SUPABASE_KEY에서만 읽는다.

const ALLOWED_ORIGINS = new Set([
  'https://hbyim.github.io',
  'https://yimschedulers.netlify.app',
]);

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.has(origin)
      ? origin
      : 'https://hbyim.github.io',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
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

exports.handler = async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin || '';

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers: corsHeaders(origin), body: '' };
  }
  if (event.httpMethod !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' }, origin);
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const supabaseKey = process.env.SUPABASE_KEY || '';
  if (!supabaseUrl || !supabaseKey) {
    // 어떤 값이 비었는지는 노출하지 않는다. 프론트엔드는 이 경우
    // localStorage/하드코딩 폴백으로 동작을 이어간다.
    return jsonResponse(503, {
      error: '서버 설정이 완료되지 않았습니다. Netlify 환경변수를 확인하세요.',
    }, origin);
  }

  return jsonResponse(200, { supabaseUrl, supabaseKey }, origin);
};
