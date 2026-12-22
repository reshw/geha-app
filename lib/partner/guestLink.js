// 게스트 초대장 링크. 로그인이 없으므로 링크가 곧 신분증이다.
//   토큰 = g.<spaceId>.<예약ID>.<서명>,  서명 = HMAC-SHA256(GUEST_LINK_SECRET) 앞 22자(132비트)
// 정산 알림톡 버튼은 /settlement?week=#{주차} 로 주소가 고정돼 있어 '주차' 자리에 이 토큰을 넣는다.
import crypto from 'node:crypto';
import { getAppBaseUrl } from '../appBaseUrl.js';
import { ApiError } from './common.js';

const TOKEN_RE = /^g\.([A-Za-z0-9_-]{1,80})\.([A-Za-z0-9_-]{1,80})\.([A-Za-z0-9_-]{22})$/;

function sign(spaceId, reservationId) {
  const secret = process.env.GUEST_LINK_SECRET;
  if (!secret || secret.length < 16) {
    throw new ApiError(500, 'server_not_configured', '서버에 GUEST_LINK_SECRET 이 설정되어 있지 않습니다.');
  }
  // 앞말로 용도를 나눠 다른 기능의 서명과 섞이지 않게 한다
  return crypto.createHmac('sha256', secret).update(`guest-invite|${spaceId}|${reservationId}`).digest('base64url').slice(0, 22);
}

export const makeInviteToken = (spaceId, reservationId) => `g.${spaceId}.${reservationId}.${sign(spaceId, reservationId)}`;

export const makeInviteUrl = (spaceId, reservationId) =>
  `${getAppBaseUrl()}/g?t=${encodeURIComponent(makeInviteToken(spaceId, reservationId))}`;

/** @returns {{ spaceId: string, reservationId: string } | null} 서명이 틀리면 null */
export function readInviteToken(token) {
  const m = TOKEN_RE.exec(typeof token === 'string' ? token : '');
  if (!m) return null;
  const want = Buffer.from(sign(m[1], m[2]));
  const got = Buffer.from(m[3]);
  return want.length === got.length && crypto.timingSafeEqual(want, got) ? { spaceId: m[1], reservationId: m[2] } : null;
}
