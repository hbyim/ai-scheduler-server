// MCP 서버 — Claude 등 MCP 클라이언트용 JSON-RPC 2.0 최소 구현 (Streamable HTTP).
//
// POST /api/mcp 로 JSON-RPC 요청을 받는다. 인증은 AI API와 같은
// Authorization: Bearer <개인 액세스 토큰> 헤더다.
// 지원 메서드: initialize, ping, tools/list, tools/call,
//             notifications/initialized (응답 없음)
// 실제 데이터 처리는 ai.js의 코어를 공유한다.

const { _ai } = require('./ai');

const PROTOCOL_VERSION = '2025-03-26';

const EVENT_INPUT_PROPERTIES = {
  title: { type: 'string', description: '일정 제목' },
  date: { type: 'string', description: '날짜 YYYY-MM-DD (Asia/Seoul)' },
  time: { type: 'string', description: '시작 시간 HH:MM. 없으면 종일 일정' },
  endTime: { type: 'string', description: '종료 시간 HH:MM. 없으면 시작 1시간 뒤' },
  endDate: { type: 'string', description: '여러 날 일정의 마지막 날 YYYY-MM-DD' },
  allDay: { type: 'boolean', description: '종일 일정 여부' },
  spaceName: { type: 'string', description: '스페이스 이름 (예: 개인, 업무)' },
  spaceId: { type: 'string', description: '스페이스 ID (spaceName 대신 사용 가능)' },
  location: { type: 'string', description: '장소' },
  note: { type: 'string', description: '메모' },
  priority: { type: 'string', enum: ['high', 'mid', 'low'], description: '우선순위' },
  completed: { type: 'boolean', description: '완료 여부' },
};

const TOOLS = [
  {
    name: 'get_briefing',
    description: '특정 날짜(기본값 오늘, Asia/Seoul)의 일정, 미완료 Inbox 할 일, Notes, 스페이스를 한 번에 조회한다. 아침 브리핑용.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '날짜 YYYY-MM-DD. 생략하면 오늘' },
      },
    },
  },
  {
    name: 'list_events',
    description: '기간(from~to, YYYY-MM-DD) 또는 검색어(q)로 일정을 조회한다. Google/iCloud 일정도 source 표시와 함께 포함된다.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '시작 날짜 YYYY-MM-DD' },
        to: { type: 'string', description: '종료 날짜 YYYY-MM-DD' },
        q: { type: 'string', description: '제목·메모·장소 검색어' },
      },
    },
  },
  {
    name: 'create_event',
    description: '새 일정을 만든다. date는 필수, time이 없으면 종일 일정이 된다.',
    inputSchema: {
      type: 'object',
      properties: EVENT_INPUT_PROPERTIES,
      required: ['title', 'date'],
    },
  },
  {
    name: 'update_event',
    description: '기존 일정을 부분 수정한다. id와 바꿀 항목만 넘기면 된다. 완료 체크는 completed: true. Google/iCloud 일정은 수정할 수 없다.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '일정 ID' },
        ...EVENT_INPUT_PROPERTIES,
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_event',
    description: '일정을 삭제한다. 되돌릴 수 없으므로, 삭제 전에 사용자에게 어떤 일정을 지울지 확인을 받아야 한다. Google/iCloud 일정은 삭제할 수 없다.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '일정 ID' },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_tasks',
    description: 'Inbox 할 일을 조회한다. status 기본값은 inbox(미완료).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['inbox', 'scheduled', 'done', 'dropped', 'all'], description: '할 일 상태' },
      },
    },
  },
  {
    name: 'create_task',
    description: 'Inbox에 새 할 일을 추가한다.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '할 일 제목' },
        note: { type: 'string', description: '메모' },
        spaceName: { type: 'string', description: '스페이스 이름 (예: 개인, 업무)' },
        priority: { type: 'string', enum: ['high', 'mid', 'low'], description: '우선순위' },
      },
      required: ['title'],
    },
  },
  {
    name: 'complete_task',
    description: 'Inbox 할 일을 완료 처리한다.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '할 일 ID' },
      },
      required: ['id'],
    },
  },
];

const READ_TOOLS = new Set(['get_briefing', 'list_events', 'list_tasks']);

async function callTool(auth, name, args = {}) {
  _ai.requireScope(auth, READ_TOOLS.has(name) ? 'read' : 'write');
  switch (name) {
    case 'get_briefing': return _ai.getBriefing(auth.userId, args.date);
    case 'list_events': return { events: await _ai.listEvents(auth.userId, args) };
    case 'create_event': return _ai.createEvent(auth.userId, args);
    case 'update_event': {
      const { id, ...input } = args;
      if (!id) throw new _ai.HttpError(400, 'id가 필요합니다.');
      return _ai.updateEvent(auth.userId, id, input);
    }
    case 'delete_event': {
      if (!args.id) throw new _ai.HttpError(400, 'id가 필요합니다.');
      return _ai.deleteEvent(auth.userId, args.id);
    }
    case 'list_tasks': return { tasks: await _ai.listTasks(auth.userId, args.status || 'inbox') };
    case 'create_task': return _ai.createTask(auth.userId, args);
    case 'complete_task': {
      if (!args.id) throw new _ai.HttpError(400, 'id가 필요합니다.');
      return _ai.updateTask(auth.userId, args.id, { completed: true });
    }
    default: throw new _ai.HttpError(404, `알 수 없는 도구입니다: ${name}`);
  }
}

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

exports.handler = async function handler(event) {
  const headers = { 'Content-Type': 'application/json; charset=utf-8' };
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers,
      body: JSON.stringify(rpcError(null, -32000, 'POST만 지원합니다.')),
    };
  }

  let request;
  try {
    request = JSON.parse(event.body || '{}');
  } catch {
    return { statusCode: 400, headers, body: JSON.stringify(rpcError(null, -32700, 'JSON 파싱 오류')) };
  }
  const { id, method, params } = request;

  // 알림(notification)은 응답하지 않는다.
  if (typeof method === 'string' && method.startsWith('notifications/')) {
    return { statusCode: 202, headers, body: '' };
  }

  let auth;
  try {
    auth = await _ai.authenticate(event);
  } catch (error) {
    const status = error instanceof _ai.HttpError ? error.statusCode : 500;
    return {
      statusCode: status,
      headers,
      body: JSON.stringify(rpcError(id ?? null, -32001, error.message || '인증에 실패했습니다.')),
    };
  }

  try {
    switch (method) {
      case 'initialize':
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify(rpcResult(id, {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: 'ai-scheduler', version: '1.0.0' },
          })),
        };
      case 'ping':
        return { statusCode: 200, headers, body: JSON.stringify(rpcResult(id, {})) };
      case 'tools/list':
        return { statusCode: 200, headers, body: JSON.stringify(rpcResult(id, { tools: TOOLS })) };
      case 'tools/call': {
        const name = params?.name;
        try {
          const data = await callTool(auth, name, params?.arguments || {});
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify(rpcResult(id, {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
            })),
          };
        } catch (error) {
          // 도구 실행 오류는 JSON-RPC 오류가 아니라 isError 결과로 돌려준다.
          return {
            statusCode: 200,
            headers,
            body: JSON.stringify(rpcResult(id, {
              content: [{ type: 'text', text: error.message || '도구 실행에 실패했습니다.' }],
              isError: true,
            })),
          };
        }
      }
      default:
        return {
          statusCode: 200,
          headers,
          body: JSON.stringify(rpcError(id ?? null, -32601, `지원하지 않는 메서드입니다: ${method}`)),
        };
    }
  } catch (error) {
    console.error('mcp handler error', error);
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify(rpcError(id ?? null, -32603, '서버 오류가 발생했습니다.')),
    };
  }
};
