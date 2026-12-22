// cardio 가 넣는 게스트 예약: 생성·취소
// - 앱의 reservationService.createReservation 과 같은 모양으로 저장한다 (reserves + dailyStats + history).
// - 게스트비 입금(Expense)은 만들지 않는다. 수입 장부는 cardio 한 곳이라 여기서도 만들면 두 번 잡힌다.
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { Timestamp, toDate } from '../mcp/db.js';
import { isActiveGuest, normalizeGender, toKstDateKey } from '../partnerOccupancy.js';
import { ApiError, bad, daysBetween, needDate, needId, needInt, needKey, needText, normalizePhone, optText, stayNights } from './common.js';
import { makeInviteUrl } from './guestLink.js';
import { sendBooked } from './alimtalk.js';

export const PARTNER_SOURCE = 'cardio';
const MAX_GUESTS_PER_DAY = 30;
const MAX_NIGHTS = 60;

export const isPartnerReservation = (r) => r.type === 'guest' && r.source === PARTNER_SOURCE;

export async function loadSpace(db, spaceId) {
  const snap = await db.doc(`spaces/${spaceId}`).get();
  if (!snap.exists) throw new ApiError(404, 'space_not_found', 'space 문서를 찾을 수 없습니다.');
  return snap.data();
}

function parseGuest(body, now) {
  const checkIn = needDate(body.checkIn, 'checkIn');
  const checkOut = needDate(body.checkOut, 'checkOut');
  const nights = daysBetween(checkIn, checkOut);
  if (nights < 0) throw bad('checkOut 은 checkIn 보다 빠를 수 없습니다.');
  if (nights > MAX_NIGHTS) throw bad(`숙박은 ${MAX_NIGHTS}박까지입니다.`);
  if (body.checkOut < toKstDateKey(now)) throw bad('이미 지난 날짜입니다.');
  const phone = normalizePhone(body.guest?.phone);
  if (!phone) throw bad('guest.phone 은 휴대폰 번호여야 합니다.');
  const gender = normalizeGender(body.guest?.gender);
  return {
    name: needText(body.guest?.name, 'guest.name', 30),
    phone,
    gender: gender === 'unknown' ? '' : gender,
    checkIn,
    checkOut,
    checkInKey: body.checkIn,
    checkOutKey: body.checkOut,
    nights,
    hostRef: needId(body.host?.ref, 'host.ref'),
    hostName: needText(body.host?.displayName, 'host.displayName', 30),
    pricePerNight: body.pricePerNight === undefined ? null : needInt(body.pricePerNight, 'pricePerNight', 0, 1_000_000),
    memo: optText(body.memo, 'memo', 200),
  };
}

// 앱과 같은 형식: YYYYMMDD(체크인)_HHMMSS(지금)_난수
const newReservationId = (checkInKey, now) => {
  const clock = new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(11, 19).replace(/:/g, '');
  return `${checkInKey.replace(/-/g, '')}_${clock}_${String(crypto.randomInt(1_000_000)).padStart(6, '0')}`;
};

/** 달력 집계(dailyStats)를 앱과 같은 규칙으로 더하거나 뺀다. 당일치기는 앱도 세지 않는다. */
function bumpDailyStats(tx, db, spaceId, { checkIn, nights, gender }, delta) {
  for (const date of stayNights(checkIn, nights)) {
    const update = { date, totalCount: FieldValue.increment(delta), guestCount: FieldValue.increment(delta), updatedAt: Timestamp.now() };
    if (gender === 'male') update.maleCount = FieldValue.increment(delta);
    if (gender === 'female') update.femaleCount = FieldValue.increment(delta);
    tx.set(db.doc(`spaces/${spaceId}/dailyStats/${date}`), update, { merge: true });
  }
}

const overlaps = (aIn, aOut, bIn, bOut) => aIn < bOut && bIn < aOut;
/** 당일치기(들어온 날 = 나간 날)는 하루를 차지하는 것으로 본다 */
const spanEnd = (checkIn, checkOut) => Math.max(checkOut.getTime(), checkIn.getTime() + 24 * 60 * 60 * 1000);

export async function createGuest({ db, spaceId, body, now = new Date() }) {
  const requestId = needKey(body.requestId, 'requestId');
  const g = parseGuest(body, now);
  const space = await loadSpace(db, spaceId);
  const pricePerNight = g.pricePerNight ?? (space.guestPricePerNight || 30000);
  const stay = { amount: pricePerNight * g.nights, pricePerNight };

  const reservationId = newReservationId(g.checkInKey, now);
  const inviteUrl = makeInviteUrl(spaceId, reservationId); // 설정이 빠졌으면 저장 전에 멈춘다
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify([g.name, g.phone, g.gender, g.checkInKey, g.checkOutKey, g.hostRef, g.pricePerNight]))
    .digest('hex');

  const requestRef = db.doc(`spaces/${spaceId}/partnerRequests/${requestId}`);
  const usageRef = db.doc(`spaces/${spaceId}/partnerUsage/${toKstDateKey(now)}`);
  const reserves = db.collection(`spaces/${spaceId}/reserves`);
  const reserveRef = db.doc(`spaces/${spaceId}/reserves/${reservationId}`);

  // 예약·집계·요청 기록을 한 번에 저장한다. 같은 requestId 가 동시에 와도 하나만 만들어진다.
  const replay = await db.runTransaction(async (tx) => {
    const requestSnap = await tx.get(requestRef);
    if (requestSnap.exists) {
      const saved = requestSnap.data();
      if (saved.fingerprint !== fingerprint) {
        throw new ApiError(409, 'request_conflict', '같은 requestId 로 다른 내용이 이미 처리되었습니다.');
      }
      return saved;
    }

    const usage = (await tx.get(usageRef)).data()?.guests || 0;
    if (usage >= MAX_GUESTS_PER_DAY) throw new ApiError(429, 'rate_limited', `하루에 ${MAX_GUESTS_PER_DAY}명까지 넣을 수 있습니다.`);

    const nearby = await tx.get(reserves.where('checkOut', '>=', Timestamp.fromDate(g.checkIn)));
    const same = nearby.docs.find((d) => {
      const r = d.data();
      if (!isActiveGuest(r) || normalizePhone(r.phone) !== g.phone) return false;
      const rIn = toDate(r.checkIn);
      const rOut = toDate(r.checkOut);
      return overlaps(rIn.getTime(), spanEnd(rIn, rOut), g.checkIn.getTime(), spanEnd(g.checkIn, g.checkOut));
    });
    if (same) {
      throw new ApiError(409, 'duplicate_guest', '같은 번호로 겹치는 날짜의 게스트 예약이 이미 있습니다.', { reservationId: same.id });
    }

    const checkIn = Timestamp.fromDate(g.checkIn);
    const checkOut = Timestamp.fromDate(g.checkOut);
    const createdAt = Timestamp.fromDate(now);
    const isDayTrip = g.nights === 0;
    tx.set(reserveRef, {
      userId: `${PARTNER_SOURCE}_${reservationId}`, // 게스트는 계정이 없다. 화면에서 서로 섞이지 않게 예약마다 다른 값.
      name: g.name,
      type: 'guest',
      gender: g.gender,
      checkIn,
      checkOut,
      nights: g.nights,
      isDayTrip,
      memo: g.memo,
      phone: g.phone,
      hostDisplayName: g.hostName,
      hostId: '',
      status: 'active',
      createdAt,
      source: PARTNER_SOURCE,
      partnerHostRef: g.hostRef,
      partnerAlimtalkCount: 1,
    });
    tx.set(reserves.doc(reservationId).collection('history').doc(), {
      timestamp: createdAt,
      changedBy: PARTNER_SOURCE,
      action: 'created',
      snapshot: { checkIn, checkOut, nights: g.nights, isDayTrip, name: g.name, type: 'guest' },
    });
    bumpDailyStats(tx, db, spaceId, g, 1);
    tx.set(usageRef, { guests: FieldValue.increment(1) }, { merge: true });
    tx.set(requestRef, { fingerprint, reservationId, stay, nights: g.nights, createdAt });
    return null;
  });

  const respond = (r, alimtalk, replayed) => ({
    reservationId: r.reservationId,
    spaceId,
    nights: r.nights,
    isDayTrip: r.nights === 0,
    stay: r.stay,
    inviteUrl: r.reservationId === reservationId ? inviteUrl : makeInviteUrl(spaceId, r.reservationId),
    alimtalk,
    replayed,
  });

  // 다시 온 요청에는 발송하지 않는다. 처음 요청이 발송 결과를 못 남기고 끊겼으면 unknown.
  if (replay) return respond(replay, replay.alimtalk || { sent: false, reason: 'unknown' }, true);

  const alimtalk = await sendBooked({ db, spaceId, space, guest: g, checkInKey: g.checkInKey, checkOutKey: g.checkOutKey, nights: g.nights, stay });
  await requestRef.update({ alimtalk }).catch((e) => console.error('알림톡 결과 기록 실패:', e.message));
  return respond({ reservationId, stay, nights: g.nights }, alimtalk, false);
}

export async function cancelGuest({ db, spaceId, body, now = new Date() }) {
  const reservationId = needId(body.reservationId, 'reservationId');
  const reason = optText(body.reason, 'reason', 200);
  const reserveRef = db.doc(`spaces/${spaceId}/reserves/${reservationId}`);
  const chargesQuery = db.collection(`spaces/${spaceId}/guestCharges`).where('reservationId', '==', reservationId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(reserveRef);
    if (!snap.exists) throw new ApiError(404, 'reservation_not_found', '예약을 찾을 수 없습니다.');
    const r = snap.data();
    if (!isPartnerReservation(r)) throw new ApiError(409, 'not_partner_reservation', 'cardio 에서 넣은 게스트 예약이 아닙니다.');
    const charges = (await tx.get(chargesQuery)).docs;

    const at = Timestamp.fromDate(now);
    if (r.status !== 'canceled') {
      const checkIn = toDate(r.checkIn);
      tx.update(reserveRef, { status: 'canceled', canceledAt: at, canceledBy: PARTNER_SOURCE, cancelReason: reason, updatedAt: at });
      tx.set(reserveRef.collection('history').doc(), {
        timestamp: at,
        changedBy: PARTNER_SOURCE,
        action: 'canceled',
        snapshot: { checkIn: r.checkIn, checkOut: r.checkOut, status: r.status || 'active', name: r.name, nights: r.nights, type: r.type },
        cancelReason: reason,
      });
      bumpDailyStats(tx, db, spaceId, { checkIn, nights: r.nights, gender: r.gender }, -1);
    }
    for (const c of charges) {
      if (c.data().status === 'pending') tx.update(c.ref, { status: 'canceled', updatedAt: at });
    }
    return {
      reservationId,
      status: 'canceled',
      // 게스트가 이미 보냈다고 한 돈. 돌려줄지는 cardio 와 멤버가 정한다.
      paidChargeIds: charges.filter((c) => ['guest_paid', 'confirmed'].includes(c.data().status)).map((c) => c.id),
    };
  });
}
