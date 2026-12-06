// lib/partnerOccupancy.js
// 파트너(cardio 등)에 내보내는 "날짜별 게스트 수" 계산 — 순수 함수만 둔다 (Firestore·HTTP 무관).
//
// 날짜 규칙 (cardio 와 합의, inbox: lounge-occupancy-api)
// - 나가는 날은 세지 않는다.
//   · 숙박:   checkIn <= D < checkOut 인 날 D 에 1명
//   · 당일치기(nights === 0 또는 isDayTrip): checkIn 날에 1명
// - 모든 날짜는 한국시간(KST) 기준. 서버 타임존과 무관.
// - base 앱의 dailyStats 는 checkIn~checkOut 양끝을 포함해 세므로 여기서는 쓰지 않고 reserves 에서 직접 계산한다.

export const OCCUPANCY_RULE = 'checkin<=D<checkout; daytrip=checkin';
export const MAX_RANGE_DAYS = 31; // to - from (일 수 차이) 상한

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 'YYYY-MM-DD' → 그 날 UTC 자정 ms. 형식·실제 달력에 맞지 않으면 null. */
const dateKeyToDay = (key) => {
  if (typeof key !== 'string' || !DATE_PATTERN.test(key)) return null;
  const ms = Date.parse(`${key}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === key ? ms : null; // 2026-02-30 같은 값 거절
};

const dayToDateKey = (dayMs) => new Date(dayMs).toISOString().slice(0, 10);

/** 시각 → KST 날짜 키 'YYYY-MM-DD' */
export const toKstDateKey = (instant) => new Date(instant.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);

/** KST 날짜 키 → 그 날 00:00 KST 시각 (Firestore 쿼리 경계용) */
export const kstDayStart = (key) => {
  const day = dateKeyToDay(key);
  return day === null ? null : new Date(day - KST_OFFSET_MS);
};

/**
 * from/to 쿼리 값 검증.
 * @returns {{ ok: true, from: string, to: string, dayCount: number } | { ok: false, error: string }}
 */
export const parseRange = (from, to) => {
  const fromDay = dateKeyToDay(from);
  const toDay = dateKeyToDay(to);
  if (fromDay === null || toDay === null) {
    return { ok: false, error: 'from, to 는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.' };
  }
  if (fromDay > toDay) {
    return { ok: false, error: 'from 은 to 보다 늦을 수 없습니다.' };
  }
  const diffDays = Math.round((toDay - fromDay) / DAY_MS);
  if (diffDays > MAX_RANGE_DAYS) {
    return { ok: false, error: `조회 범위는 최대 ${MAX_RANGE_DAYS}일입니다. (to - from <= ${MAX_RANGE_DAYS})` };
  }
  return { ok: true, from, to, dayCount: diffDays + 1 };
};

export const normalizeGender = (value) => {
  const g = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (g === 'male' || g === 'm') return 'male';
  if (g === 'female' || g === 'f') return 'female';
  return 'unknown';
};

/** 게스트 예약인가 (취소된 예약 제외). status 가 없는 옛 문서는 base 와 같이 active 로 본다. */
export const isActiveGuest = (reserve) =>
  reserve?.type === 'guest' && (reserve.status ?? 'active') === 'active';

/** 이 예약이 점유하는 날짜 키 목록 (규칙은 파일 위 주석). */
export const occupiedDateKeys = (reserve) => {
  const checkIn = reserve.checkIn;
  const checkOut = reserve.checkOut;
  if (!(checkIn instanceof Date) || Number.isNaN(checkIn.getTime())) return [];

  const startKey = toKstDateKey(checkIn);
  if (reserve.nights === 0 || reserve.isDayTrip === true) return [startKey];

  if (!(checkOut instanceof Date) || Number.isNaN(checkOut.getTime())) return [];
  const endKey = toKstDateKey(checkOut);

  const keys = [];
  for (let day = dateKeyToDay(startKey); day < dateKeyToDay(endKey); day += DAY_MS) {
    keys.push(dayToDateKey(day));
  }
  return keys;
};

/**
 * 날짜별 게스트 수. from~to 의 모든 날짜를 0명인 날까지 빠짐없이 돌려준다.
 * @param {Array} reserves  checkIn/checkOut 이 Date 로 바뀐 예약 객체들
 * @param {string} from     'YYYY-MM-DD' (parseRange 통과한 값)
 * @param {string} to       'YYYY-MM-DD'
 */
export const computeGuestOccupancy = (reserves, from, to) => {
  const fromDay = dateKeyToDay(from);
  const toDay = dateKeyToDay(to);

  const days = [];
  const byKey = new Map();
  for (let day = fromDay; day <= toDay; day += DAY_MS) {
    const entry = { date: dayToDateKey(day), guests: { total: 0, male: 0, female: 0, unknown: 0 } };
    days.push(entry);
    byKey.set(entry.date, entry.guests);
  }

  for (const reserve of reserves) {
    if (!isActiveGuest(reserve)) continue;
    const gender = normalizeGender(reserve.gender);
    for (const key of occupiedDateKeys(reserve)) {
      const guests = byKey.get(key);
      if (!guests) continue; // 조회 범위 밖
      guests.total += 1;
      guests[gender] += 1;
    }
  }

  return days;
};
