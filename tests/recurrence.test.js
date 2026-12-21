const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 반복 펼침 순수 로직을 잘라내어 검증하고,
// AI API(ai.js)의 같은 로직이 동일한 결과를 내는지도 확인한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('function recParseDate');
const end = html.indexOf('function recurrenceLabel', start);
assert.ok(start >= 0 && end > start, 'recurrence pure logic not found');
const expandFront = eval(`(() => { ${html.slice(start, end)} return expandRecurrenceDates; })()`);
const { _ai } = require('../netlify/functions/ai');
const expandAi = _ai.expandRecurrenceDates;

function both(master, rec, from, to) {
  const front = expandFront(master, rec, from, to);
  assert.deepEqual(expandAi(master, rec, from, to), front, 'front/ai expansion mismatch');
  return front;
}

test('매일 반복은 범위 안에서만 펼친다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 1 }, '2026-12-23', '2026-12-26'),
    ['2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26'],
  );
});

test('매일 interval 3은 3일 간격이다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 3 }, '2026-12-21', '2026-12-31'),
    ['2026-12-21', '2026-12-24', '2026-12-27', '2026-12-30'],
  );
});

test('매주 요일 지정: 월·수 반복, 시작일 이전 요일은 제외', () => {
  // 2026-12-21은 월요일
  assert.deepEqual(
    both('2026-12-21', { freq: 'weekly', interval: 1, byWeekday: [1, 3] }, '2026-12-21', '2027-01-06'),
    ['2026-12-21', '2026-12-23', '2026-12-28', '2026-12-30', '2027-01-04', '2027-01-06'],
  );
  // 수요일 시작, 월·수 지정이면 같은 주 월요일은 나오지 않는다
  assert.deepEqual(
    both('2026-12-23', { freq: 'weekly', interval: 1, byWeekday: [1, 3] }, '2026-12-21', '2026-12-31'),
    ['2026-12-23', '2026-12-28', '2026-12-30'],
  );
});

test('매주 interval 2는 격주다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'weekly', interval: 2, byWeekday: [1] }, '2026-12-21', '2027-01-31'),
    ['2026-12-21', '2027-01-04', '2027-01-18'],
  );
});

test('매월 말일: 1월 31일 시작은 2월 말일로 당겨지고 3월은 31일로 돌아온다', () => {
  assert.deepEqual(
    both('2027-01-31', { freq: 'monthly', interval: 1 }, '2027-01-01', '2027-05-31'),
    ['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31'],
  );
});

test('매월 interval 2', () => {
  assert.deepEqual(
    both('2026-12-15', { freq: 'monthly', interval: 2 }, '2026-12-01', '2027-06-30'),
    ['2026-12-15', '2027-02-15', '2027-04-15', '2027-06-15'],
  );
});

test('until은 종료 날짜를 포함한다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 1, until: '2026-12-24' }, '2026-12-01', '2027-01-31'),
    ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'],
  );
});

test('count는 범위 밖에서 이미 지난 occurrence까지 포함해 센다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 1, count: 3 }, '2026-12-23', '2027-01-31'),
    ['2026-12-23'],
  );
  assert.deepEqual(
    both('2026-12-21', { freq: 'weekly', interval: 1, byWeekday: [1, 3], count: 4 }, '2026-12-01', '2027-02-28'),
    ['2026-12-21', '2026-12-23', '2026-12-28', '2026-12-30'],
  );
});

test('exceptions 날짜는 빠지지만 count에서는 소비된다', () => {
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 1, exceptions: ['2026-12-22'] }, '2026-12-21', '2026-12-25'),
    ['2026-12-21', '2026-12-23', '2026-12-24', '2026-12-25'],
  );
  assert.deepEqual(
    both('2026-12-21', { freq: 'daily', interval: 1, count: 3, exceptions: ['2026-12-22'] }, '2026-12-21', '2026-12-31'),
    ['2026-12-21', '2026-12-23'],
  );
});

test('잘못된 recurrence는 빈 배열', () => {
  assert.deepEqual(both('2026-12-21', null, '2026-12-01', '2026-12-31'), []);
  assert.deepEqual(both('2026-12-21', { freq: 'yearly' }, '2026-12-01', '2026-12-31'), []);
});
