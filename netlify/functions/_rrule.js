// 앱 recurrence 객체 {freq, interval, byWeekday, until, count, exceptions}
// ↔ ICS/Google RRULE·EXDATE 문자열 변환. icloud.js와 gcal.js가 공유한다.
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const FREQ = { daily: 'DAILY', weekly: 'WEEKLY', monthly: 'MONTHLY' };
const FREQ_REV = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly' };

function compactDate(ds) { return String(ds).replace(/-/g, ''); }

// until(YYYY-MM-DD, 그날 포함) → RRULE UNTIL 값.
// 시간 일정(DTSTART에 TZID/UTC)은 UNTIL도 UTC datetime이어야 하므로
// 한국 시간 그날 23:59:59를 UTC로 바꾼다. 종일 일정은 날짜만 쓴다.
function untilValue(until, allDay) {
  if (allDay) return compactDate(until);
  const ms = Date.parse(`${until}T23:59:59+09:00`);
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function recurrenceToRrule(recurrence, allDay) {
  if (!recurrence || !FREQ[recurrence.freq]) return null;
  const parts = [`FREQ=${FREQ[recurrence.freq]}`];
  const interval = Math.max(1, Math.floor(recurrence.interval) || 1);
  if (interval > 1) parts.push(`INTERVAL=${interval}`);
  if (recurrence.freq === 'weekly' && recurrence.byWeekday?.length) {
    const days = [...new Set(recurrence.byWeekday)]
      .filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
      .sort((a, b) => a - b)
      .map(d => DAYS[d]);
    if (days.length) parts.push(`BYDAY=${days.join(',')}`);
  }
  if (recurrence.count) parts.push(`COUNT=${Math.max(1, Math.floor(recurrence.count))}`);
  else if (recurrence.until) parts.push(`UNTIL=${untilValue(recurrence.until, allDay)}`);
  return `RRULE:${parts.join(';')}`;
}

// exceptions(날짜 목록) → EXDATE 줄. 시간 일정은 마스터 시작 시각과 맞춰야
// occurrence가 정확히 제외되므로 TZID와 시각을 붙인다.
function exceptionsToExdate(recurrence, master) {
  const exceptions = [...new Set(recurrence?.exceptions || [])].filter(Boolean).sort();
  if (!exceptions.length) return null;
  if (!master?.time) {
    return `EXDATE;VALUE=DATE:${exceptions.map(compactDate).join(',')}`;
  }
  const t = master.time.replace(':', '') + '00';
  return `EXDATE;TZID=Asia/Seoul:${exceptions.map(ds => `${compactDate(ds)}T${t}`).join(',')}`;
}

function recurrenceLines(recurrence, master) {
  const lines = [];
  const rrule = recurrenceToRrule(recurrence, !master?.time);
  if (rrule) lines.push(rrule);
  const exdate = rrule ? exceptionsToExdate(recurrence, master) : null;
  if (exdate) lines.push(exdate);
  return lines;
}

// UNTIL 값 → YYYY-MM-DD (한국 날짜). UTC datetime이면 KST로 변환한다.
function parseUntil(value) {
  const raw = String(value || '').trim();
  if (/^\d{8}$/.test(raw)) return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z?$/.exec(raw);
  if (!m) return null;
  if (!raw.endsWith('Z')) return `${m[1]}-${m[2]}-${m[3]}`;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0))));
  const get = t => parts.find(p => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

// RRULE 문자열("RRULE:..." 또는 값만) → recurrence 객체. 지원하지 않는
// 규칙(YEARLY, 서수 BYDAY 등)은 null을 반환해 단발로 취급하게 한다.
function parseRrule(value) {
  const raw = String(value || '').replace(/^RRULE:/i, '').trim();
  if (!raw) return null;
  const params = {};
  raw.split(';').forEach(part => {
    const eq = part.indexOf('=');
    if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1);
  });
  const freq = FREQ_REV[(params.FREQ || '').toUpperCase()];
  if (!freq) return null;
  // 앱 모델에 없는 BYxxx가 있으면 잘못 펼치는 대신 포기한다.
  const unsupported = Object.keys(params).filter(k =>
    !['FREQ', 'INTERVAL', 'BYDAY', 'UNTIL', 'COUNT', 'WKST'].includes(k));
  if (unsupported.length) return null;
  let byWeekday = null;
  if (params.BYDAY) {
    const days = params.BYDAY.split(',').map(d => DAYS.indexOf(d.trim().toUpperCase()));
    if (days.some(d => d < 0)) return null; // 1MO 같은 서수 요일 미지원
    if (freq === 'weekly') byWeekday = [...new Set(days)].sort((a, b) => a - b);
    else if (freq === 'monthly') return null; // 매월 특정 요일 미지원
  }
  return {
    freq,
    interval: Math.max(1, Math.floor(Number(params.INTERVAL)) || 1),
    byWeekday,
    until: params.UNTIL ? parseUntil(params.UNTIL) : null,
    count: params.COUNT ? Math.max(1, Math.floor(Number(params.COUNT)) || 0) || null : null,
    exceptions: [],
  };
}

// EXDATE 줄들(파라미터 포함 가능)에서 제외 날짜(YYYY-MM-DD) 목록을 뽑는다.
function parseExdates(lines) {
  const dates = new Set();
  (lines || []).forEach(line => {
    const value = String(line).split(':').slice(1).join(':');
    value.split(',').forEach(v => {
      const raw = v.trim();
      const m = /^(\d{4})(\d{2})(\d{2})/.exec(raw);
      if (!m) return;
      if (raw.endsWith('Z') && raw.length > 8) {
        const d = parseUntil(raw);
        if (d) dates.add(d);
      } else {
        dates.add(`${m[1]}-${m[2]}-${m[3]}`);
      }
    });
  });
  return [...dates].sort();
}

// RRULE/EXDATE 줄 배열(Google recurrence 배열, ICS 속성 줄) → recurrence 객체
function parseRecurrenceLines(lines) {
  const list = (lines || []).map(l => String(l));
  const rruleLine = list.find(l => /^RRULE[:;]/i.test(l));
  if (!rruleLine) return null;
  const recurrence = parseRrule(rruleLine.split(':').slice(1).join(':'));
  if (!recurrence) return null;
  recurrence.exceptions = parseExdates(list.filter(l => /^EXDATE[:;]/i.test(l)));
  return recurrence;
}

module.exports = {
  recurrenceToRrule,
  exceptionsToExdate,
  recurrenceLines,
  parseRrule,
  parseExdates,
  parseRecurrenceLines,
};
