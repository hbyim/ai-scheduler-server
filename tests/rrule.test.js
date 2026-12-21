const test = require('node:test');
const assert = require('node:assert/strict');

const {
  recurrenceToRrule,
  exceptionsToExdate,
  recurrenceLines,
  parseRrule,
  parseRecurrenceLines,
} = require('../netlify/functions/_rrule');

test('매주 월요일 반복이 RRULE로 변환된다', () => {
  assert.equal(
    recurrenceToRrule({ freq: 'weekly', interval: 1, byWeekday: [1] }, false),
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
  );
});

test('격주 월·수 + 횟수 제한', () => {
  assert.equal(
    recurrenceToRrule({ freq: 'weekly', interval: 2, byWeekday: [3, 1], count: 10 }, false),
    'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=10',
  );
});

test('시간 일정의 until은 한국 날짜 끝을 UTC로 바꾼다', () => {
  // 2026-12-31 23:59:59 KST = 2026-12-31 14:59:59 UTC
  assert.equal(
    recurrenceToRrule({ freq: 'daily', interval: 1, until: '2026-12-31' }, false),
    'RRULE:FREQ=DAILY;UNTIL=20261231T145959Z',
  );
});

test('종일 일정의 until은 날짜만 쓴다', () => {
  assert.equal(
    recurrenceToRrule({ freq: 'monthly', interval: 1, until: '2027-06-30' }, true),
    'RRULE:FREQ=MONTHLY;UNTIL=20270630',
  );
});

test('exceptions가 EXDATE 줄이 된다 (시간/종일)', () => {
  const rec = { freq: 'weekly', byWeekday: [1], exceptions: ['2026-12-28', '2026-12-21'] };
  assert.equal(
    exceptionsToExdate(rec, { time: '10:00' }),
    'EXDATE;TZID=Asia/Seoul:20261221T100000,20261228T100000',
  );
  assert.equal(
    exceptionsToExdate(rec, { time: null }),
    'EXDATE;VALUE=DATE:20261221,20261228',
  );
  assert.equal(exceptionsToExdate({ freq: 'weekly', exceptions: [] }, { time: '10:00' }), null);
});

test('recurrenceLines는 RRULE과 EXDATE를 함께 낸다', () => {
  const lines = recurrenceLines(
    { freq: 'weekly', interval: 1, byWeekday: [1], exceptions: ['2026-12-28'] },
    { time: '09:30' },
  );
  assert.deepEqual(lines, [
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
    'EXDATE;TZID=Asia/Seoul:20261228T093000',
  ]);
  assert.deepEqual(recurrenceLines(null, { time: '09:30' }), []);
});

test('RRULE 파싱: 매주 요일·간격·횟수', () => {
  assert.deepEqual(parseRrule('RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=10'), {
    freq: 'weekly', interval: 2, byWeekday: [1, 3], until: null, count: 10, exceptions: [],
  });
});

test('RRULE 파싱: UTC UNTIL을 한국 날짜로 되돌린다', () => {
  const rec = parseRrule('FREQ=DAILY;UNTIL=20261231T145959Z');
  assert.equal(rec.until, '2026-12-31');
  assert.equal(parseRrule('FREQ=MONTHLY;UNTIL=20270630').until, '2027-06-30');
});

test('지원하지 않는 규칙은 null (연간, 서수 요일, BYSETPOS)', () => {
  assert.equal(parseRrule('FREQ=YEARLY'), null);
  assert.equal(parseRrule('FREQ=MONTHLY;BYDAY=1MO'), null);
  assert.equal(parseRrule('FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1'), null);
  assert.equal(parseRrule(''), null);
});

test('Google recurrence 배열 왕복: RRULE + EXDATE', () => {
  const rec = {
    freq: 'weekly', interval: 1, byWeekday: [1], until: null, count: null,
    exceptions: ['2026-12-28'],
  };
  const lines = recurrenceLines(rec, { time: '10:00' });
  assert.deepEqual(parseRecurrenceLines(lines), rec);
});

test('EXDATE 여러 줄·UTC 값 파싱', () => {
  const rec = parseRecurrenceLines([
    'RRULE:FREQ=WEEKLY;BYDAY=MO',
    'EXDATE;TZID=Asia/Seoul:20261221T100000',
    'EXDATE:20261228T010000Z', // 10:00 KST
  ]);
  assert.deepEqual(rec.exceptions, ['2026-12-21', '2026-12-28']);
});
