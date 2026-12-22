// lib/partnerAuth.js
// /api/partner/* (외부 서비스가 base 를 읽는 서버 전용 API) 공통 인증·접근 제어.
//
// 새 파트너·새 공간을 연결할 때는 코드를 고치지 않고 Vercel 환경변수만 바꾼다.
// - LOUNGE_PARTNER_SECRET : 파트너가 보내는 Bearer 값. 쉼표로 여러 개 가능
//                           (교체 시 새 값을 먼저 추가 → 파트너 쪽 변경 → 옛 값 제거). VITE_ 접두 금지.
// - LOUNGE_PARTNER_SPACES : 읽기를 허용하는 spaceId 목록 (쉼표 구분). 여기 없는 space 는 403.
//
// 쓰기 API(게스트 생성·금액 수신, api/partner/guest.js)는 읽기와 비밀·허용 목록을 나눈다.
// - LOUNGE_PARTNER_WRITE_SECRET / LOUNGE_PARTNER_WRITE_SPACES : 형식은 위와 같음
//
// 값은 문서·inbox·로그에 쓰지 않는다.

import { createHash, timingSafeEqual } from 'node:crypto';

const parseList = (value) =>
  String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// 길이가 달라도 timingSafeEqual 이 던지지 않고 길이도 새지 않도록 SHA-256 으로 맞춰 비교한다.
const digest = (value) => createHash('sha256').update(String(value)).digest();

/**
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
const authenticateWith = (req, envName) => {
  const secrets = parseList(process.env[envName]);
  if (secrets.length === 0) {
    return { ok: false, status: 500, error: `서버에 ${envName} 이 설정되어 있지 않습니다.` };
  }

  const header = req.headers?.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return { ok: false, status: 401, error: 'Unauthorized' };

  const given = digest(match[1].trim());
  // 하나라도 맞는지 — 모두 비교해 일치 위치로 시간 차이가 나지 않게 한다.
  let matched = false;
  for (const secret of secrets) {
    if (timingSafeEqual(given, digest(secret))) matched = true;
  }
  return matched ? { ok: true } : { ok: false, status: 401, error: 'Unauthorized' };
};

export const authenticatePartner = (req) => authenticateWith(req, 'LOUNGE_PARTNER_SECRET');
export const authenticatePartnerWrite = (req) => authenticateWith(req, 'LOUNGE_PARTNER_WRITE_SECRET');

export const isPartnerWriteSpaceAllowed = (spaceId) => parseList(process.env.LOUNGE_PARTNER_WRITE_SPACES).includes(spaceId);
export const isPartnerSpaceAllowed = (spaceId) => parseList(process.env.LOUNGE_PARTNER_SPACES).includes(spaceId);
