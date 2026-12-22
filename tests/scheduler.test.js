const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 배치 엔진 순수 로직을 잘라내어 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('function schedToMin');
const end = html.indexOf('// ─── 자동 배치 UI', start);
assert.ok(start >= 0 && end > start, 'scheduler pure logic not found');
const planDay = eval(`(() => { ${html.slice(start, end)} return planDay; })()`);

const RULES = {
  bufferMinutes: 10,
  maxFillRatio: 0.7,
  defaultMinutes: 30,
  dayWindow: { start: '09:00', end: '22:00' },
  spaceWindows: {
    '업무': { start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5] },
    '개인': { start: '18:00', end: '22:00' },
  },
  defaultWindow: { start: '09:00', end: '22:00' },
};
// 2026-12-22는 화요일
const DATE = '2026-12-22';
const FIXED = [
  { date: DATE, time: '12:00', endTime: '13:00', title: '팀점' },
  { date: DATE, time: '14:00', endTime: '15:00', title: 'Edu 미팅' },
  { date: DATE, time: '18:00', endTime: '19:00', title: '회식' },
];

test('빈 시간에 배치하고 고정 일정과 겹치지 않는다', () => {
  const { placements, unplaced } = planDay({
    date: DATE, fixedEvents: FIXED, rules: RULES,
    tasks: [{ id: 'a', estimatedMinutes: 60, spaceName: '업무' }],
  });
  assert.equal(unplaced.length, 0);
  assert.deepEqual(placements, [{ taskId: 'a', start: '09:00', end: '10:00' }]);
});

test('버퍼 10분을 고정 일정과 배치 사이에 둔다', () => {
  const { placements } = planDay({
    date: DATE, fixedEvents: FIXED, rules: RULES,
    tasks: [
      { id: 'a', estimatedMinutes: 170, spaceName: '업무', priority: 'high' },
      { id: 'b', estimatedMinutes: 30, spaceName: '업무', priority: 'low' },
    ],
  });
  // a: 09:00-11:50 (12:00 팀점 앞 버퍼 10분), b는 13:10 이후 첫 슬롯
  assert.deepEqual(placements[0], { taskId: 'a', start: '09:00', end: '11:50' });
  assert.equal(placements[1].start, '13:10');
});

test('하루 빈 시간의 70% 상한을 넘으면 배치하지 않는다', () => {
  // 고정 일정 없이 업무 창 09-18시=540분, dayWindow 09-22시 빈 시간 780분, 상한 546분
  const tasks = Array.from({ length: 10 }, (_, i) => ({
    id: 't' + i, estimatedMinutes: 60, spaceName: '업무',
  }));
  const { placements, unplaced } = planDay({
    date: DATE, fixedEvents: [], rules: { ...RULES, bufferMinutes: 0 }, tasks,
  });
  assert.equal(placements.length, 9); // 540분, 10번째는 상한 초과
  assert.equal(unplaced.length, 1);
  assert.match(unplaced[0].reason, /상한/);
});

test('마감 임박 > 우선순위 > 짧은 소요 순으로 정렬한다', () => {
  const { placements } = planDay({
    date: DATE, fixedEvents: [], rules: { ...RULES, maxFillRatio: 1 },
    tasks: [
      { id: 'low', estimatedMinutes: 30, spaceName: '업무', priority: 'low' },
      { id: 'due', estimatedMinutes: 30, spaceName: '업무', priority: 'low', deadline: DATE },
      { id: 'high', estimatedMinutes: 30, spaceName: '업무', priority: 'high' },
    ],
  });
  assert.deepEqual(placements.map(p => p.taskId), ['due', 'high', 'low']);
  assert.equal(placements[0].start, '09:00');
});

test('스페이스 시간대 밖에는 배치하지 않는다 (개인=저녁, 업무=주말 불가)', () => {
  const personal = planDay({
    date: DATE, fixedEvents: FIXED, rules: RULES,
    tasks: [{ id: 'p', estimatedMinutes: 30, spaceName: '개인' }],
  });
  // 회식 18-19시 + 버퍼 → 19:10부터
  assert.deepEqual(personal.placements, [{ taskId: 'p', start: '19:10', end: '19:40' }]);

  // 2026-12-26은 토요일
  const weekend = planDay({
    date: '2026-12-26', fixedEvents: [], rules: RULES,
    tasks: [{ id: 'w', estimatedMinutes: 30, spaceName: '업무' }],
  });
  assert.equal(weekend.placements.length, 0);
  assert.match(weekend.unplaced[0].reason, /요일/);
});

test('오늘이면 현재 시각 이후에만 배치한다', () => {
  const { placements } = planDay({
    date: DATE, fixedEvents: FIXED, rules: RULES, now: '15:32',
    tasks: [{ id: 'a', estimatedMinutes: 30, spaceName: '업무' }],
  });
  assert.equal(placements[0].start, '15:35');
});

test('마감 지난 항목과 빈 시간 없는 항목은 이유와 함께 unplaced', () => {
  const { placements, unplaced } = planDay({
    date: DATE, fixedEvents: FIXED, rules: RULES,
    tasks: [
      { id: 'past', estimatedMinutes: 30, spaceName: '업무', deadline: '2026-12-21' },
      { id: 'big', estimatedMinutes: 600, spaceName: '업무' },
    ],
  });
  assert.equal(placements.length, 0);
  assert.match(unplaced.find(u => u.taskId === 'past').reason, /마감/);
  assert.ok(unplaced.find(u => u.taskId === 'big'));
});

test('소요 미입력은 기본 30분, 종일 고정 일정은 무시한다', () => {
  const { placements } = planDay({
    date: DATE, rules: RULES,
    fixedEvents: [{ date: DATE, allDay: true, title: '종일' }],
    tasks: [{ id: 'a', spaceName: '업무' }],
  });
  assert.deepEqual(placements, [{ taskId: 'a', start: '09:00', end: '09:30' }]);
});

test('에너지: focus는 오전, light는 오후 슬롯을 선호한다', () => {
  const fixed = [{ date: DATE, time: '09:00', endTime: '10:00' }];
  const focus = planDay({
    date: DATE, fixedEvents: fixed, rules: RULES,
    tasks: [{ id: 'f', estimatedMinutes: 30, spaceName: '업무', energy: 'focus' }],
  });
  assert.equal(focus.placements[0].start, '10:10');
  const light = planDay({
    date: DATE, fixedEvents: [], rules: RULES,
    tasks: [{ id: 'l', estimatedMinutes: 30, spaceName: '업무', energy: 'light' }],
  });
  assert.equal(light.placements[0].start, '13:00');
});
