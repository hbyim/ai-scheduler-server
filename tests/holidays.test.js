const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 프론트엔드 인라인 스크립트의 공휴일·음력 순수 로직을 잘라내어 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
const start = html.indexOf('const KR_HOLIDAYS');
const end = html.indexOf('// ─── 공휴일·음력 끝', start);
assert.ok(start >= 0 && end > start, 'holiday pure logic not found');
const { holidayName, lunarLabel, KR_HOLIDAYS } = eval(
  `(() => { ${html.slice(start, end)} return { holidayName, lunarLabel, KR_HOLIDAYS }; })()`,
);

test('2026년 주요 공휴일 날짜가 정확하다', () => {
  assert.equal(holidayName('2026-02-17'), '설날');
  assert.equal(holidayName('2026-02-16'), '설날 연휴');
  assert.equal(holidayName('2026-09-25'), '추석');
  assert.equal(holidayName('2026-05-24'), '부처님오신날');
  assert.equal(holidayName('2026-05-25'), '대체공휴일(부처님오신날)');
  assert.equal(holidayName('2026-03-02'), '대체공휴일(삼일절)');
  assert.equal(holidayName('2026-08-17'), '대체공휴일(광복절)');
  assert.equal(holidayName('2026-10-05'), '대체공휴일(개천절)');
  assert.equal(holidayName('2026-05-01'), '노동절');
  assert.equal(holidayName('2026-07-17'), '제헌절');
  assert.equal(holidayName('2026-12-25'), '성탄절');
  assert.equal(holidayName('2026-12-21'), null);
});

test('2025년 겹친 어린이날·부처님오신날과 추석 대체공휴일', () => {
  assert.equal(holidayName('2025-01-29'), '설날');
  assert.equal(holidayName('2025-05-05'), '어린이날·부처님오신날');
  assert.equal(holidayName('2025-05-06'), '대체공휴일(어린이날·부처님오신날)');
  assert.equal(holidayName('2025-10-06'), '추석');
  assert.equal(holidayName('2025-10-08'), '대체공휴일(추석)');
  assert.equal(holidayName('2025-03-03'), '대체공휴일(삼일절)');
  // 2025년에는 노동절·제헌절이 아직 공휴일이 아니다.
  assert.equal(holidayName('2025-05-01'), null);
  assert.equal(holidayName('2025-07-17'), null);
});

test('2027년 대체공휴일이 규칙대로 들어 있다', () => {
  assert.equal(holidayName('2027-02-07'), '설날');
  assert.equal(holidayName('2027-02-09'), '대체공휴일(설날)');
  assert.equal(holidayName('2027-05-03'), '대체공휴일(노동절)');
  assert.equal(holidayName('2027-05-13'), '부처님오신날');
  assert.equal(holidayName('2027-07-19'), '대체공휴일(제헌절)');
  assert.equal(holidayName('2027-08-16'), '대체공휴일(광복절)');
  assert.equal(holidayName('2027-09-15'), '추석');
  assert.equal(holidayName('2027-10-04'), '대체공휴일(개천절)');
  assert.equal(holidayName('2027-10-11'), '대체공휴일(한글날)');
  assert.equal(holidayName('2027-12-27'), '대체공휴일(성탄절)');
  // 현충일(일요일)은 대체공휴일 대상이 아니다.
  assert.equal(holidayName('2027-06-06'), '현충일');
  assert.equal(holidayName('2027-06-07'), null);
});

test('공휴일 데이터는 2025~2027 범위만 담는다', () => {
  const years = [...new Set(Object.keys(KR_HOLIDAYS).map(d => d.slice(0, 4)))].sort();
  assert.deepEqual(years, ['2025', '2026', '2027']);
  assert.equal(holidayName('2028-01-01'), null);
});

test('음력 변환이 설날·추석·부처님오신날과 일치한다', () => {
  assert.equal(lunarLabel('2025-01-29'), '음 1/1');
  assert.equal(lunarLabel('2025-10-06'), '음 8/15');
  assert.equal(lunarLabel('2025-05-05'), '음 4/8');
  assert.equal(lunarLabel('2026-02-17'), '음 1/1');
  assert.equal(lunarLabel('2026-09-25'), '음 8/15');
  assert.equal(lunarLabel('2026-05-24'), '음 4/8');
  assert.equal(lunarLabel('2027-02-07'), '음 1/1');
  assert.equal(lunarLabel('2027-09-15'), '음 8/15');
  assert.equal(lunarLabel('2027-05-13'), '음 4/8');
});

test('음력 윤달을 구분한다 (2025년 윤6월)', () => {
  assert.equal(lunarLabel('2025-07-25'), '음 윤6/1');
});
