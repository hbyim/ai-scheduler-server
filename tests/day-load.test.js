const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 과밀 판정·밀린 일정 순수 로직을 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('function schedToMin');
const end = html.indexOf('// ─── 자동 배치 UI', start);
assert.ok(start >= 0 && end > start, 'scheduler pure logic not found');
const { analyzeDayLoad, selectOverdue } = eval(
  `(() => { ${html.slice(start, end)} return { analyzeDayLoad, selectOverdue }; })()`
);

const DATE = '2026-12-22';

test('버퍼 없이 붙은 일정 쌍을 짚어준다 (회식→pt)', () => {
  const load = analyzeDayLoad({
    date: DATE, bufferMinutes: 10,
    events: [
      { id: 'a', title: '회식', date: DATE, time: '18:00', endTime: '19:00', source: 'icloud' },
      { id: 'b', title: 'pt', date: DATE, time: '19:00', endTime: '20:00', source: 'icloud' },
      { id: 'c', title: '팀점', date: DATE, time: '12:00', endTime: '13:00', source: 'icloud' },
    ],
  });
  assert.equal(load.tightPairs.length, 1);
  assert.equal(load.tightPairs[0].aTitle, '회식');
  assert.equal(load.tightPairs[0].bTitle, 'pt');
  assert.equal(load.tightPairs[0].gapMinutes, 0);
  assert.equal(load.overCapacity, false);
});

test('용량 85%를 넘으면 과밀로 판정하고 미룰 후보를 제안한다', () => {
  const events = [];
  // 09:00-22:00 창(780분)에 12시간 채움
  events.push({ id: 'm', title: '회의', date: DATE, time: '09:00', endTime: '17:00', source: 'gcal' });
  events.push({ id: 'low', title: '자료 정리', date: DATE, time: '17:10', endTime: '21:10', priority: 'low' });
  events.push({ id: 'high', title: '보고서', date: DATE, time: '21:10', endTime: '22:00', priority: 'high' });
  const load = analyzeDayLoad({ date: DATE, events, bufferMinutes: 10 });
  assert.equal(load.overCapacity, true);
  assert.ok(load.ratio > 0.85);
  // 미룰 후보 1순위는 우선순위 낮은 로컬 일정
  assert.equal(load.deferCandidates[0].id, 'low');
  // 외부 일정은 후보에서 제외
  assert.ok(!load.deferCandidates.some(c => c.id === 'm'));
});

test('완료·종일 일정은 과밀 계산에서 제외한다', () => {
  const load = analyzeDayLoad({
    date: DATE,
    events: [
      { id: 'a', title: '끝난 일', date: DATE, time: '09:00', endTime: '21:00', completed: true },
      { id: 'b', title: '종일', date: DATE, time: null, allDay: true },
    ],
  });
  assert.equal(load.busyMinutes, 0);
  assert.equal(load.overCapacity, false);
  assert.equal(load.tightPairs.length, 0);
});

test('겹치는 일정은 점유 시간을 중복 계산하지 않는다', () => {
  const load = analyzeDayLoad({
    date: DATE, windowStart: '09:00', windowEnd: '13:00',
    events: [
      { id: 'a', title: 'A', date: DATE, time: '09:00', endTime: '11:00' },
      { id: 'b', title: 'B', date: DATE, time: '10:00', endTime: '12:00' },
    ],
  });
  assert.equal(load.busyMinutes, 180);
  assert.equal(load.tightPairs[0].gapMinutes, -60);
});

test('밀린 일정은 어제 이전 미완료 로컬 시간 일정만 고른다', () => {
  const overdue = selectOverdue([
    { id: '1', title: '어제 일', date: '2026-12-21', time: '10:00', endTime: '11:00' },
    { id: '2', title: '오늘 일', date: DATE, time: '10:00', endTime: '11:00' },
    { id: '3', title: '완료한 일', date: '2026-12-20', time: '10:00', completed: true },
    { id: '4', title: '외부 일정', date: '2026-12-20', time: '10:00', source: 'gcal' },
    { id: '5', title: '반복 마스터', date: '2026-12-01', time: '09:00', recurrence: { freq: 'weekly' } },
    { id: '6', title: '종일 일정', date: '2026-12-20', time: null, allDay: true },
    { id: '7', title: '기간 일정 진행 중', date: '2026-12-20', endDate: '2026-12-23', time: '09:00' },
    { id: '8', title: '그제 일', date: '2026-12-20', time: '15:00', endTime: '16:00' },
  ], DATE);
  assert.deepEqual(overdue.map(e => e.id), ['8', '1']);
});
