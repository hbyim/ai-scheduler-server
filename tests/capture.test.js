const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 캡처 추출 순수 로직을 잘라내어 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('function capFmtDate');
const end = html.indexOf('// ─── AI 캡처 UI', start);
assert.ok(start >= 0 && end > start, 'capture pure logic not found');
const api = eval(`(() => { ${html.slice(start, end)}
  return { extractCaptureCandidates, capParseLine }; })()`);

// 기준일 2026-12-22는 화요일
const TODAY = '2026-12-22';

test('날짜·시간·장소 추출: 12월 25일 오후 3시', () => {
  const [c] = api.extractCaptureCandidates('12월 25일 오후 3시 팀 회식 장소: 강남역', TODAY);
  assert.equal(c.kind, 'event');
  assert.equal(c.date, '2026-12-25');
  assert.equal(c.time, '15:00');
  assert.equal(c.location, '강남역');
  assert.match(c.title, /팀 회식/);
});

test('ISO 날짜와 24시간 표기, @장소', () => {
  const [c] = api.extractCaptureCandidates('2026-12-25 15:00 회의 @본사 회의실', TODAY);
  assert.equal(c.date, '2026-12-25');
  assert.equal(c.time, '15:00');
  assert.equal(c.location, '본사');
});

test('상대 날짜: 내일, 다음 주 화요일, 3시 반', () => {
  const [a] = api.extractCaptureCandidates('내일 오전 10시 병원', TODAY);
  assert.equal(a.date, '2026-12-23');
  assert.equal(a.time, '10:00');
  const [b] = api.extractCaptureCandidates('다음 주 화요일 3시 반 미팅', TODAY);
  assert.equal(b.date, '2026-12-29');
  assert.equal(b.time, '15:30');
});

test('모호한 표현은 마감 있는 Inbox 후보', () => {
  const [c] = api.extractCaptureCandidates('다음 주 화요일쯤 보고서 검토 30분', TODAY);
  assert.equal(c.kind, 'inbox');
  assert.equal(c.deadline, '2026-12-29');
  assert.equal(c.estimatedMinutes, 30);
  assert.match(c.title, /보고서 검토/);
});

test('날짜 없는 항목은 Inbox, 소요 시간 추출', () => {
  const [c] = api.extractCaptureCandidates('자료 정리 1시간', TODAY);
  assert.equal(c.kind, 'inbox');
  assert.equal(c.deadline, null);
  assert.equal(c.estimatedMinutes, 60);
});

test('다중 후보 줄 단위 분리', () => {
  const list = api.extractCaptureCandidates(
    '12월 24일 오후 7시 pt\n12월 25일 종일 가족 모임\n장보기 30분', TODAY);
  assert.equal(list.length, 3);
  assert.equal(list[0].time, '19:00');
  assert.equal(list[1].kind, 'event');
  assert.equal(list[1].time, null);
  assert.equal(list[2].kind, 'inbox');
});

test('시간 범위와 기간', () => {
  const [a] = api.extractCaptureCandidates('12월 24일 14:00~15:30 워크숍', TODAY);
  assert.equal(a.time, '14:00');
  assert.equal(a.endTime, '15:30');
  const [b] = api.extractCaptureCandidates('12월 28일 ~ 30일 여행', TODAY);
  assert.equal(b.date, '2026-12-28');
  assert.equal(b.endDate, '2026-12-30');
});

test('지난 날짜는 내년으로', () => {
  const [c] = api.extractCaptureCandidates('1월 5일 신년회 오후 6시', TODAY);
  assert.equal(c.date, '2027-01-05');
  assert.equal(c.time, '18:00');
});
