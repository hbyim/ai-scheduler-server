const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 Phase 6 순수 로직을 잘라내어 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('// ─── Phase 6 확장 순수 로직');
const end = html.indexOf('// ─── Phase 6 확장 UI', start);
assert.ok(start >= 0 && end > start, 'phase6 pure logic not found');
const api = eval(`(() => { ${html.slice(start, end)}
  return { freeSlotsForDay, weekFreeText, BUILTIN_TEMPLATES, templateItems, goalBreakdown, travelBlockSpec, weatherKind, weatherAdvice };
})()`);

// 2026-12-22는 화요일
const DATE = '2026-12-22';
const FIXED = [
  { date: DATE, time: '12:00', endTime: '13:00', title: '팀점' },
  { date: DATE, time: '14:00', endTime: '15:00', title: 'Edu 미팅' },
  { date: DATE, time: '18:00', endTime: '19:00', title: '회식' },
];

test('빈 시간 구간을 고정 일정 사이에서 계산한다', () => {
  const slots = api.freeSlotsForDay(DATE, FIXED, '09:00', '22:00', 60);
  assert.deepEqual(slots.map(s => `${s.start}–${s.end}`),
    ['09:00–12:00', '13:00–14:00', '15:00–18:00', '19:00–22:00']);
});

test('겹치는 일정과 기간 일정, 종일 일정을 처리한다', () => {
  const events = [
    { date: DATE, time: '10:00', endTime: '12:00', title: 'A' },
    { date: DATE, time: '11:00', endTime: '13:00', title: 'B' },
    { date: DATE, time: null, allDay: true, title: '종일' },
    { date: '2026-12-21', endDate: '2026-12-23', time: '20:00', endTime: '21:00', title: '기간' },
  ];
  const slots = api.freeSlotsForDay(DATE, events, '09:00', '22:00', 30);
  // 기간 일정이 그날 전체를 차지하므로 빈 시간 없음
  assert.deepEqual(slots, []);
  const slots2 = api.freeSlotsForDay(DATE, events.slice(0, 3), '09:00', '22:00', 30);
  assert.deepEqual(slots2.map(s => `${s.start}–${s.end}`), ['09:00–10:00', '13:00–22:00']);
});

test('이번 주 빈 시간 텍스트를 만든다', () => {
  const text = api.weekFreeText(DATE, FIXED, { days: 2, minMinutes: 60 });
  assert.match(text, /12\/22\(화\) 09:00–12:00/);
  assert.match(text, /12\/23\(수\) 09:00–22:00/);
  const none = api.weekFreeText(DATE, [{ date: DATE, endDate: '2026-12-29', time: '09:00', endTime: '22:00' }], { days: 3 });
  assert.match(none, /비어 있는 시간이 없어요/);
});

test('기본 템플릿 항목을 소요 시간과 함께 꺼낸다', () => {
  assert.deepEqual(api.BUILTIN_TEMPLATES.map(t => t.name), ['출장 준비', '시험 주간', '주간 정리']);
  const items = api.templateItems(api.BUILTIN_TEMPLATES[0]);
  assert.ok(items.length >= 4);
  assert.ok(items.every(i => i.title && i.estimatedMinutes > 0));
  assert.deepEqual(api.templateItems({ items: [{ title: '  ', estimatedMinutes: 10 }, { title: '메일' }] }),
    [{ title: '메일', estimatedMinutes: 30 }]);
});

test('목표를 이번 주 블록으로 쪼갠다', () => {
  // 2026-12-20은 일요일
  const items = api.goalBreakdown({ goal: '영어 회화', count: 3, minutes: 30, weekStart: '2026-12-20' });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(i => i.title), ['영어 회화 (1/3)', '영어 회화 (2/3)', '영어 회화 (3/3)']);
  assert.ok(items.every(i => i.estimatedMinutes === 30));
  assert.ok(items[0].deadline < items[1].deadline && items[1].deadline < items[2].deadline);
  assert.deepEqual(api.goalBreakdown({ goal: '  ', count: 3, minutes: 30, weekStart: '2026-12-20' }), []);
  assert.equal(api.goalBreakdown({ goal: '운동', count: 99, minutes: 60, weekStart: '2026-12-20' }).length, 14);
});

test('이동 블록 명세를 앞/뒤로 만든다', () => {
  const ev = { title: '회식', date: DATE, time: '18:00', endTime: '19:00', location: '서초' };
  assert.deepEqual(api.travelBlockSpec(ev, 'before', 30),
    { title: '이동: 회식 → 서초', date: DATE, time: '17:30', endTime: '18:00' });
  assert.deepEqual(api.travelBlockSpec(ev, 'after', 60),
    { title: '이동: 회식에서 복귀', date: DATE, time: '19:00', endTime: '20:00' });
  assert.equal(api.travelBlockSpec({ ...ev, time: '00:15', endTime: '01:00' }, 'before', 30), null);
  assert.equal(api.travelBlockSpec({ ...ev, time: null }, 'before', 30), null);
});

test('날씨 종류와 야외 일정 실내 대안 제안', () => {
  assert.equal(api.weatherKind(0), 'clear');
  assert.equal(api.weatherKind(61), 'rain');
  assert.equal(api.weatherKind(73), 'snow');
  assert.match(api.weatherAdvice(61, ['팀점', '한강 러닝']), /비 예보.*한강 러닝.*실내 대안/);
  assert.match(api.weatherAdvice(73, ['등산']), /눈 예보/);
  assert.equal(api.weatherAdvice(61, ['회의']), '');
  assert.equal(api.weatherAdvice(0, ['러닝']), '');
});
