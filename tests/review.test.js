const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 회고·학습 순수 로직을 잘라내어 검증한다.
// schedToMin은 배치 엔진 구간에 있어 함께 가져온다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const schedStart = html.indexOf('function schedToMin');
const schedEnd = html.indexOf('function planDay', schedStart);
const start = html.indexOf('function reviewShiftDate');
const end = html.indexOf('// ─── 회고·학습 UI', start);
assert.ok(schedStart >= 0 && schedEnd > schedStart, 'schedToMin not found');
assert.ok(start >= 0 && end > start, 'review pure logic not found');
const api = eval(`(() => { ${html.slice(schedStart, schedEnd)} ${html.slice(start, end)}
  return { reviewWeekRange, reviewMonthRange, summarizePeriod, balanceShares,
    estimatePatterns, correctionFor, applyCorrection, postponePatterns }; })()`);

// 2026-12-22는 화요일, 그 주 월요일은 12-21, 일요일은 12-27
test('주간/월간 범위 계산', () => {
  assert.deepEqual(api.reviewWeekRange('2026-12-22'), { start: '2026-12-21', end: '2026-12-27' });
  assert.deepEqual(api.reviewWeekRange('2026-12-27'), { start: '2026-12-21', end: '2026-12-27' });
  assert.deepEqual(api.reviewMonthRange('2026-12-22'), { start: '2026-12-01', end: '2026-12-31' });
  assert.deepEqual(api.reviewMonthRange('2027-02-10'), { start: '2027-02-01', end: '2027-02-28' });
});

const EVENTS = [
  { id: 'a', title: '회의 준비', date: '2026-12-21', time: '09:00', endTime: '10:00', completed: true, spaceId: 'w', spaceName: '업무' },
  { id: 'b', title: '보고서', date: '2026-12-22', time: '10:00', endTime: '11:30', completed: false, spaceId: 'w', spaceName: '업무' },
  { id: 'c', title: '운동', date: '2026-12-22', time: '19:00', endTime: '20:00', completed: true, spaceId: 'p', spaceName: '개인' },
  { id: 'd', title: '종일', date: '2026-12-22', allDay: true, completed: true, spaceId: 'p', spaceName: '개인' },
  { id: 'e', title: '지난주', date: '2026-12-14', time: '09:00', endTime: '10:00', completed: true, spaceId: 'w', spaceName: '업무' },
];

test('기간 요약: 실제 소요 기록 우선, 스페이스별 시간과 완료율', () => {
  const wk = api.summarizePeriod(EVENTS, { a: { minutes: 90 } }, '2026-12-21', '2026-12-27');
  assert.equal(wk.total, 4);
  assert.equal(wk.completed, 3);
  assert.equal(wk.completionRate, 0.75);
  // 실제: a 90(기록 우선) + c 60 + d 0(종일) = 150, 계획: 60+90+60 = 210
  assert.equal(wk.actualMinutes, 150);
  assert.equal(wk.plannedMinutes, 210);
  const work = wk.spaces.find(sp => sp.spaceName === '업무');
  assert.equal(work.actualMinutes, 90);
  assert.equal(work.completionRate, 0.5);
  assert.equal(work.share, 0.6);
  assert.deepEqual(wk.mostFocusedDay, { date: '2026-12-21', minutes: 90, count: 1 });
});

test('빈 기간은 우아하게 빈 상태', () => {
  const wk = api.summarizePeriod([], {}, '2026-12-21', '2026-12-27');
  assert.equal(wk.total, 0);
  assert.equal(wk.completionRate, null);
  assert.equal(wk.mostFocusedDay, null);
  assert.deepEqual(wk.spaces, []);
});

test('삶의 균형: 목표 비율과의 차이', () => {
  const wk = api.summarizePeriod(EVENTS, { a: { minutes: 90 } }, '2026-12-21', '2026-12-27');
  const bal = api.balanceShares(wk.spaces, { w: 50 });
  const work = bal.find(sp => sp.spaceName === '업무');
  assert.equal(work.sharePct, 60);
  assert.equal(work.goalPct, 50);
  assert.equal(work.diffPct, 10);
  const personal = bal.find(sp => sp.spaceName === '개인');
  assert.equal(personal.goalPct, null);
  assert.equal(personal.diffPct, null);
});

test('소요 시간 패턴: 3건 이상만, 키워드 우선 보정', () => {
  const records = [
    { title: '회의 준비 A', spaceName: '업무', estimated: 30, actual: 45 },
    { title: '회의 준비 B', spaceName: '업무', estimated: 30, actual: 42 },
    { title: '회의 자료', spaceName: '업무', estimated: 60, actual: 84 },
    { title: '운동', spaceName: '개인', estimated: 60, actual: 60 },
  ];
  const patterns = api.estimatePatterns(records, 3);
  const kw = patterns.find(p => p.kind === 'keyword' && p.key === '회의');
  assert.ok(kw, '회의 키워드 패턴이 있어야 한다');
  assert.equal(kw.count, 3);
  assert.equal(kw.ratio, 1.4);
  // 개인 스페이스는 1건이라 패턴 없음
  assert.equal(patterns.find(p => p.kind === 'space' && p.key === '개인'), undefined);
  const corr = api.correctionFor('회의 준비 C', '업무', patterns);
  assert.equal(corr.kind, 'keyword');
  assert.equal(api.applyCorrection(30, corr), 40); // 30*1.4=42 → 5분 단위 40
  assert.equal(api.applyCorrection(30, null), 30);
  assert.equal(api.correctionFor('운동', '개인', patterns), null);
});

test('미루기 패턴: 요일·시간대별 미완료 비율과 데이터 부족', () => {
  const few = api.postponePatterns(EVENTS, '2026-12-22');
  assert.equal(few.sufficient, false);
  const many = [
    ...Array.from({ length: 4 }, (_, i) => ({
      id: 'm' + i, date: '2026-12-14', time: '09:00', endTime: '10:00',
      completed: i === 0, spaceName: '업무',
    })), // 2026-12-14 월요일 오전, 3/4 미완료
    { id: 'x', date: '2026-12-15', time: '19:00', endTime: '20:00', completed: true, spaceName: '개인' },
    { id: 'y', date: '2026-12-16', time: '19:00', endTime: '20:00', completed: true, spaceName: '개인' },
  ];
  const p = api.postponePatterns(many, '2026-12-22');
  assert.equal(p.sufficient, true);
  assert.equal(p.byWeekday[0].key, '월요일');
  assert.equal(p.byWeekday[0].incomplete, 3);
  assert.equal(p.byTimeBand[0].key, '오전');
  assert.equal(p.bySpace[0].key, '업무');
});
