// 한국시간(KST, UTC+9) 기준 날짜 계산. 서버 타임존과 무관하게 앱(브라우저, KST)과 같은 결과를 낸다.
// 날짜는 'YYYY-MM-DD' 문자열로 다루고, 계산은 UTC getter 로만 한다.

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const pad = (n, len = 2) => String(n).padStart(len, '0');

// 지금 이 순간의 한국시간 벽시계 값 (UTC getter 로 읽는다)
export const kstWallNow = (now = new Date()) => new Date(now.getTime() + KST_OFFSET_MS);

export const todayKst = (now = new Date()) => {
  const w = kstWallNow(now);
  return `${w.getUTCFullYear()}-${pad(w.getUTCMonth() + 1)}-${pad(w.getUTCDate())}`;
};

export const isValidDateString = (str) => {
  const m = DATE_PATTERN.exec(str || '');
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
};

const dateStringToUtc = (str) => {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

const utcToDateString = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

export const addDays = (str, days) => utcToDateString(new Date(dateStringToUtc(str).getTime() + days * DAY_MS));

// ISO 8601 주차 ID (YYYY-Wxx). 앱의 settlementService.getWeekId 와 같은 규칙.
export const weekIdOf = (dateStr) => {
  const target = dateStringToUtc(dateStr);
  const dayOfWeek = (target.getUTCDay() + 6) % 7; // 월=0
  target.setUTCDate(target.getUTCDate() - dayOfWeek + 3); // 그 주 목요일

  const year = target.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);

  const weekNumber = 1 + Math.floor((target - firstThursday) / (7 * DAY_MS));
  return `${year}-W${pad(weekNumber)}`;
};

// 주차 ID → 월요일·일요일 날짜 문자열
export const weekDates = (weekId) => {
  const m = /^(\d{4})-W(\d{2})$/.exec(weekId || '');
  if (!m) return null;
  const year = +m[1];
  const week = +m[2];
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7));
  const sunday = new Date(monday.getTime() + 6 * DAY_MS);
  return { monday: utcToDateString(monday), sunday: utcToDateString(sunday) };
};

// '2026-W49' → '11.30~12.06' (앱의 formatWeekRange 와 같은 표기)
export const formatWeekRange = (weekId) => {
  const dates = weekDates(weekId);
  if (!dates) return weekId || '';
  const md = (s) => `${s.slice(5, 7)}.${s.slice(8, 10)}`;
  return `${md(dates.monday)}~${md(dates.sunday)}`;
};

// 한국시간 자정(그 날짜 00:00 KST)의 실제 시각
export const kstMidnight = (dateStr) => new Date(dateStringToUtc(dateStr).getTime() - KST_OFFSET_MS);

// 주의 시작(월 00:00 KST)·끝(일 23:59:59.999 KST) 실제 시각
export const weekBounds = (weekId) => {
  const { monday } = weekDates(weekId);
  const start = kstMidnight(monday);
  return { start, end: new Date(start.getTime() + 7 * DAY_MS - 1) };
};

// 앱과 같은 형식의 문서 ID (KST 기준)
export const receiptIdNow = (now = new Date()) => {
  const w = kstWallNow(now);
  return `${utcToDateString(w)}T${pad(w.getUTCHours())}${pad(w.getUTCMinutes())}${pad(w.getUTCSeconds())}`;
};

export const expenseIdNow = (now = new Date()) => {
  const w = kstWallNow(now);
  return `${utcToDateString(w)}T${pad(w.getUTCHours())}${pad(w.getUTCMinutes())}`;
};

// Date → 한국시간 'YYYY-MM-DD'
export const dateToKstString = (date) => (date ? todayKst(date) : '');
