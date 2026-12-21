const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// 인라인 스크립트의 순수 로직만 잘라내어 검증한다.
const html = fs.readFileSync(path.join(__dirname, '..', 'static', 'index.html'), 'utf8');
function extract(name, nextName) {
  const start = html.indexOf(`function ${name}`);
  assert.ok(start >= 0, `${name} not found`);
  const end = html.indexOf(`function ${nextName}`, start);
  assert.ok(end > start, `${nextName} not found after ${name}`);
  return html.slice(start, end);
}
const layoutTimedEvents = eval(`(${extract('layoutTimedEvents', 'timedBlock').trim()})`);
const eventMatchesQuery = eval(`(${extract('eventMatchesQuery', 'openSearch').trim()})`);

test('겹치지 않는 일정은 한 컬럼을 쓴다', () => {
  const r = layoutTimedEvents([
    { id: 'a', start: 540, end: 600 },
    { id: 'b', start: 600, end: 660 },
  ]);
  assert.deepEqual(r, { a: { col: 0, cols: 1 }, b: { col: 0, cols: 1 } });
});

test('겹치는 두 일정은 두 컬럼으로 나뉜다', () => {
  const r = layoutTimedEvents([
    { id: 'a', start: 540, end: 660 },
    { id: 'b', start: 600, end: 720 },
  ]);
  assert.deepEqual(r, { a: { col: 0, cols: 2 }, b: { col: 1, cols: 2 } });
});

test('세 일정이 겹치면 세 컬럼, 끝난 컬럼은 재사용한다', () => {
  const r = layoutTimedEvents([
    { id: 'a', start: 540, end: 600 },
    { id: 'b', start: 570, end: 660 },
    { id: 'c', start: 590, end: 630 },
    { id: 'd', start: 630, end: 690 },
  ]);
  assert.equal(r.a.cols, 3);
  assert.equal(r.b.col, 1);
  assert.equal(r.c.col, 2);
  assert.equal(r.d.col, 0);
  assert.equal(r.d.cols, 3);
});

test('떨어진 겹침 그룹은 컬럼 수를 따로 계산한다', () => {
  const r = layoutTimedEvents([
    { id: 'a', start: 540, end: 660 },
    { id: 'b', start: 600, end: 720 },
    { id: 'c', start: 840, end: 900 },
  ]);
  assert.equal(r.a.cols, 2);
  assert.deepEqual(r.c, { col: 0, cols: 1 });
});

test('검색은 제목·장소·노트를 대소문자 없이 찾는다', () => {
  const e = { title: 'Team Meeting', location: '서초', note: '자료 준비' };
  assert.equal(eventMatchesQuery(e, 'meeting'), true);
  assert.equal(eventMatchesQuery(e, '서초'), true);
  assert.equal(eventMatchesQuery(e, '자료'), true);
  assert.equal(eventMatchesQuery(e, '없는말'), false);
  assert.equal(eventMatchesQuery(e, '  '), false);
});
