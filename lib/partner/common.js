// 파트너 쓰기 API 공통: 오류 형식, 입력 검사, 날짜·전화번호 정리
import { kstDayStart, toKstDateKey } from '../partnerOccupancy.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 응답 { error, code, detail? } 로 나가는 오류 */
export class ApiError extends Error {
  constructor(status, code, message, detail) {
    super(message);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export const bad = (message, code = 'bad_request') => new ApiError(400, code, message);

const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const KEY_RE = /^[A-Za-z0-9_-]{8,120}$/;

export function needId(value, label) {
  if (typeof value !== 'string' || !ID_RE.test(value)) throw bad(`${label} 형식이 올바르지 않습니다.`);
  return value;
}

/** requestId, chargeId 처럼 파트너가 만드는 고유값 (문서 ID 로도 쓴다) */
export function needKey(value, label) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) throw bad(`${label} 는 8~120자의 영문·숫자·_·- 여야 합니다.`);
  return value;
}

export function needText(value, label, max) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!text) throw bad(`${label} 이(가) 필요합니다.`);
  if (text.length > max) throw bad(`${label} 은(는) ${max}자까지입니다.`);
  return text;
}

export const optText = (value, label, max) => (value === undefined || value === null || value === '' ? '' : needText(value, label, max));

export function needInt(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) throw bad(`${label} 은(는) ${min}~${max} 사이의 정수여야 합니다.`);
  return value;
}

/** 'YYYY-MM-DD' (한국 날짜) → 그 날 00:00 KST. 앱이 저장하는 예약 날짜와 같은 시각이다. */
export function needDate(value, label) {
  const at = typeof value === 'string' ? kstDayStart(value) : null;
  if (!at) throw bad(`${label} 는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.`);
  return at;
}

export const daysBetween = (from, to) => Math.round((to.getTime() - from.getTime()) / DAY_MS);

/** 숙박하는 날(나가는 날 제외)의 날짜 키 */
export const stayNights = (checkIn, nights) =>
  Array.from({ length: nights }, (_, i) => toKstDateKey(new Date(checkIn.getTime() + i * DAY_MS)));

/** 하이픈·공백·+82 를 정리해 0 으로 시작하는 숫자만 남긴다. 휴대폰 번호가 아니면 null. */
export function normalizePhone(value) {
  let digits = String(value ?? '').replace(/[^0-9]/g, '');
  if (digits.startsWith('82')) digits = `0${digits.slice(2).replace(/^0/, '')}`;
  return /^01[0-9]{8,9}$/.test(digits) ? digits : null;
}
