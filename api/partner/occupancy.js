// api/partner/occupancy.js
// 파트너(cardio 아지트 현황 등)용 서버 전용 읽기 API — 날짜별 게스트 수(남녀 포함).
//
//   GET /api/partner/occupancy?space=<spaceId>&from=YYYY-MM-DD&to=YYYY-MM-DD
//   Authorization: Bearer <LOUNGE_PARTNER_SECRET>
//
// - 게스트(type 'guest', status active) 예약만 센다. 멤버 예약·이름·전화·초대자 등 개인 정보는 내보내지 않는다.
// - 날짜 규칙·검증은 lib/partnerOccupancy.js, 인증·허용 공간은 lib/partnerAuth.js (환경변수로 관리).
// - 응답 코드: 200 / 400 잘못된 파라미터 / 401 인증 실패 / 403 허용 안 된 space / 404 space 없음 / 405 GET 외 / 500·502 서버 문제
// - 에러 본문: { error, detail? }

import { getAdminDb, getAdminInitError } from '../../lib/firebaseAdmin.js';
import { authenticatePartner, isPartnerSpaceAllowed } from '../../lib/partnerAuth.js';
import { OCCUPANCY_RULE, parseRange, kstDayStart, computeGuestOccupancy } from '../../lib/partnerOccupancy.js';

const toDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

const first = (value) => (Array.isArray(value) ? value[0] : value);

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, max-age=0');

  const fail = (status, error, detail) => {
    res.status(status).json(detail === undefined ? { error } : { error, detail });
  };

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return fail(405, 'Method Not Allowed', `${req.method} 는 지원하지 않습니다. GET 만 가능합니다.`);
  }

  const auth = authenticatePartner(req);
  if (!auth.ok) return fail(auth.status, auth.error);

  const spaceId = String(first(req.query?.space) || '').trim();
  const from = first(req.query?.from);
  const to = first(req.query?.to);

  if (!spaceId) return fail(400, 'Bad Request', 'space 가 필요합니다.');
  const range = parseRange(from, to);
  if (!range.ok) return fail(400, 'Bad Request', range.error);

  if (!isPartnerSpaceAllowed(spaceId)) {
    return fail(403, 'Forbidden', '이 space 는 파트너 조회가 허용되어 있지 않습니다.');
  }

  const db = getAdminDb();
  if (!db) {
    return fail(500, 'Firebase Admin 이 초기화되지 않았습니다.', getAdminInitError()?.message);
  }

  try {
    const spaceRef = db.collection('spaces').doc(spaceId);
    const spaceSnap = await spaceRef.get();
    if (!spaceSnap.exists) return fail(404, 'Not Found', 'space 문서를 찾을 수 없습니다.');

    // checkOut 이 조회 시작일(00:00 KST) 이후인 예약만 가져온다.
    // 단일 필드 범위 조건이라 복합 인덱스가 필요 없고, 나머지 조건(checkIn <= to 등)은 계산 단계에서 걸러진다.
    const snapshot = await spaceRef
      .collection('reserves')
      .where('checkOut', '>=', kstDayStart(range.from))
      .get();

    const reserves = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      if (data.type !== 'guest') return; // 필요한 필드만 남기고 멤버 예약은 즉시 버린다
      reserves.push({
        type: data.type,
        status: data.status,
        gender: data.gender,
        nights: data.nights,
        isDayTrip: data.isDayTrip,
        checkIn: toDate(data.checkIn),
        checkOut: toDate(data.checkOut),
      });
    });

    const days = computeGuestOccupancy(reserves, range.from, range.to);

    return res.status(200).json({
      space: { id: spaceId, name: spaceSnap.data().name || spaceId },
      from: range.from,
      to: range.to,
      rule: OCCUPANCY_RULE,
      days,
    });
  } catch (error) {
    console.error('❌ partner/occupancy 실패:', error);
    return fail(502, 'Firestore 조회에 실패했습니다.', error.message);
  }
}
