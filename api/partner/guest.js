// 게스트 연결 API. 함수 수를 늘리지 않으려고 한 함수에서 경로로 나눈다 (vercel.json 이 ?__p= 로 넘김).
//
// cardio 서버 전용 (Authorization: Bearer LOUNGE_PARTNER_WRITE_SECRET)
//   POST /api/partner/guests                  게스트 예약 + 접수 알림톡
//   POST /api/partner/guests/cancel           취소
//   POST /api/partner/guest-charges           낼 돈 받기 + 정산 알림톡
//   GET  /api/partner/guest-charges           상태 조회
//   POST /api/partner/guest-charges/confirm   멤버가 입금 확인
// 게스트 화면(/g)  서명 링크 토큰
//   POST /api/guest-invite                    { action: 'info' | 'opened' | 'paid', token }
// 정기 작업        Authorization: Bearer CRON_SECRET
//   GET  /api/guest-events-retry              cardio 에 못 보낸 알림 다시 보내기
//
// 문서: docs/PARTNER_API.md
import { getDb } from '../../lib/mcp/db.js';
import { readBody } from '../../lib/mcp/http.js';
import { authenticatePartnerWrite, isPartnerWriteSpaceAllowed } from '../../lib/partnerAuth.js';
import { ApiError, bad, needId } from '../../lib/partner/common.js';
import { cancelGuest, createGuest } from '../../lib/partner/guests.js';
import { confirmCharge, listCharges, putCharge } from '../../lib/partner/charges.js';
import { inviteInfo, markOpened, markPaid } from '../../lib/partner/invite.js';
import { retryEvents } from '../../lib/partner/events.js';

const PARTNER_ROUTES = {
  'POST guests': createGuest,
  'POST guests/cancel': cancelGuest,
  'POST guest-charges': putCharge,
  'POST guest-charges/confirm': confirmCharge,
  'GET guest-charges': listCharges,
};
const INVITE_ACTIONS = { info: inviteInfo, opened: markOpened, paid: markPaid };

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function jsonBody(req) {
  const body = readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('본문은 JSON 객체여야 합니다.');
  return body;
}

async function partner(req, url, name) {
  const run = PARTNER_ROUTES[`${req.method} ${name}`];
  if (!run) {
    const known = Object.keys(PARTNER_ROUTES).some((k) => k.endsWith(` ${name}`));
    throw known ? new ApiError(405, 'method_not_allowed', `${req.method} 는 지원하지 않습니다.`) : new ApiError(404, 'not_found', '없는 경로입니다.');
  }
  const auth = authenticatePartnerWrite(req);
  if (!auth.ok) throw new ApiError(auth.status, auth.status === 401 ? 'unauthorized' : 'server_not_configured', auth.error);

  const body = req.method === 'GET' ? {} : jsonBody(req);
  const spaceId = needId(req.method === 'GET' ? url.searchParams.get('space') : body.spaceId, 'spaceId');
  if (!isPartnerWriteSpaceAllowed(spaceId)) throw new ApiError(403, 'space_not_allowed', '이 space 는 허용되어 있지 않습니다.');
  return run({ db: getDb(), spaceId, body, reservation: url.searchParams.get('reservation'), since: url.searchParams.get('since') });
}

async function invite(req) {
  if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'POST 만 지원합니다.');
  const { action, token, chargeIds } = jsonBody(req);
  const run = Object.hasOwn(INVITE_ACTIONS, action) ? INVITE_ACTIONS[action] : null;
  if (!run) throw bad('알 수 없는 동작입니다.');
  return run({ db: getDb(), token, chargeIds });
}

async function retry(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new ApiError(500, 'server_not_configured', 'CRON_SECRET 이 설정되어 있지 않습니다.');
  if (req.headers.authorization !== `Bearer ${secret}`) throw new ApiError(401, 'unauthorized', 'Unauthorized');
  return retryEvents(getDb());
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = (url.searchParams.get('__p') || url.pathname).replace(/\/+$/, '');
  try {
    let out;
    if (path.startsWith('/api/partner/')) out = await partner(req, url, path.slice('/api/partner/'.length));
    else if (path === '/api/guest-invite') out = await invite(req);
    else if (path === '/api/guest-events-retry') out = await retry(req);
    else throw new ApiError(404, 'not_found', '없는 경로입니다.');
    return send(res, 200, out);
  } catch (e) {
    if (e instanceof ApiError) return send(res, e.status, { error: e.message, code: e.code, ...(e.detail ? { detail: e.detail } : {}) });
    console.error('api/partner/guest 오류:', path, e);
    return send(res, 502, { error: '저장소 처리에 실패했습니다.', code: 'storage_failed' });
  }
}
