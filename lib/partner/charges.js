// 게스트가 낼 돈. 금액을 정하는 곳은 cardio 이고 여기서는 받아 보여 주고 알린다.
//   pending(안 보냄) → guest_paid(게스트가 '보냈어요') → confirmed(멤버 확인) / canceled
import { Timestamp, toDate } from '../mcp/db.js';
import { ApiError, bad, needDate, needId, needInt, needKey, needText, optText } from './common.js';
import { isPartnerReservation, loadSpace } from './guests.js';
import { guestAccount, MAX_ALIMTALK_PER_GUEST, sendCharge } from './alimtalk.js';
import { makeInviteUrl } from './guestLink.js';

const MAX_AMOUNT = 2_000_000;

function parseCharge(body) {
  const amount = needInt(body.amount, 'amount', 1, MAX_AMOUNT);
  needDate(body.dueDate, 'dueDate');
  const raw = body.lines ?? [];
  if (!Array.isArray(raw) || raw.length > 10) throw bad('lines 는 10줄까지의 목록이어야 합니다.');
  const lines = raw.map((l) => ({ label: needText(l?.label, 'lines.label', 30), amount: needInt(l?.amount, 'lines.amount', 0, MAX_AMOUNT) }));
  if (lines.length && lines.reduce((sum, l) => sum + l.amount, 0) !== amount) throw bad('lines 의 합이 amount 와 다릅니다.', 'lines_mismatch');
  return { amount, dueDate: body.dueDate, lines, period: optText(body.period, 'period', 30) };
}

const contentKey = (c) => JSON.stringify([c.amount, c.dueDate, c.lines.map((l) => [l.label, l.amount]), c.period]);

export async function putCharge({ db, spaceId, body, now = new Date() }) {
  const chargeId = needKey(body.chargeId, 'chargeId');
  const reservationId = needId(body.reservationId, 'reservationId');
  const content = parseCharge(body);
  const notify = body.notify !== false;
  const amend = body.amend === true;

  const space = await loadSpace(db, spaceId);
  if (!guestAccount(space)) throw new ApiError(409, 'account_not_set', '방에 게스트비 계좌가 설정되어 있지 않습니다.');
  const payUrl = makeInviteUrl(spaceId, reservationId);

  const reserveRef = db.doc(`spaces/${spaceId}/reserves/${reservationId}`);
  const chargeRef = db.doc(`spaces/${spaceId}/guestCharges/${chargeId}`);

  const saved = await db.runTransaction(async (tx) => {
    const [reserveSnap, chargeSnap] = await Promise.all([tx.get(reserveRef), tx.get(chargeRef)]);
    if (!reserveSnap.exists) throw new ApiError(404, 'reservation_not_found', '예약을 찾을 수 없습니다.');
    const reservation = reserveSnap.data();
    if (!isPartnerReservation(reservation)) throw new ApiError(409, 'not_partner_reservation', 'cardio 에서 넣은 게스트 예약이 아닙니다.');

    const old = chargeSnap.exists ? chargeSnap.data() : null;
    if (old && old.reservationId !== reservationId) throw new ApiError(409, 'charge_conflict', '같은 chargeId 가 다른 예약에 쓰였습니다.');
    // 같은 내용이 다시 오면(재시도) 저장도 발송도 하지 않는다
    if (old && contentKey(old) === contentKey(content)) {
      return { reservation, status: old.status, alimtalk: old.alimtalk || { sent: false, reason: 'unknown' }, replayed: true };
    }
    if (reservation.status === 'canceled') throw new ApiError(409, 'reservation_canceled', '취소된 예약입니다.');
    if (old && !amend) throw new ApiError(409, 'charge_conflict', '같은 chargeId 의 내용이 다릅니다. 고치려면 amend: true 로 보내 주세요.');

    const count = reservation.partnerAlimtalkCount || 0;
    const allowed = notify && count < MAX_ALIMTALK_PER_GUEST;
    const alimtalk = !notify ? { sent: false, reason: 'not_requested' } : allowed ? null : { sent: false, reason: 'limit_reached' };
    const at = Timestamp.fromDate(now);
    tx.set(chargeRef, { ...content, reservationId, status: 'pending', alimtalk, guestPaidAt: null, createdAt: old?.createdAt || at, updatedAt: at });
    if (allowed) tx.update(reserveRef, { partnerAlimtalkCount: count + 1 });
    return { reservation, status: 'pending', alimtalk, replayed: false };
  });

  let { alimtalk } = saved;
  if (!alimtalk) {
    alimtalk = await sendCharge({ db, spaceId, space, reservationId, reservation: saved.reservation, amount: content.amount });
    await chargeRef.update({ alimtalk }).catch((e) => console.error('알림톡 결과 기록 실패:', e.message));
  }
  const nameMismatch = !!body.displayName && String(body.displayName).trim() !== saved.reservation.name;
  return { chargeId, status: saved.status, payUrl, alimtalk, replayed: saved.replayed, ...(nameMismatch ? { nameMismatch } : {}) };
}

export async function listCharges({ db, spaceId, reservation, since }) {
  let query = db.collection(`spaces/${spaceId}/guestCharges`);
  if (reservation) {
    query = query.where('reservationId', '==', needId(reservation, 'reservation'));
  } else {
    const at = since ? new Date(since) : null;
    if (!at || Number.isNaN(at.getTime())) throw bad('reservation 또는 since(ISO 시각)가 필요합니다.');
    query = query.where('updatedAt', '>=', Timestamp.fromDate(at));
  }
  const snap = await query.limit(200).get();
  return {
    charges: snap.docs.map((d) => {
      const c = d.data();
      return {
        chargeId: d.id,
        reservationId: c.reservationId,
        amount: c.amount,
        dueDate: c.dueDate,
        status: c.status,
        guestPaidAt: toDate(c.guestPaidAt)?.toISOString() ?? null,
        updatedAt: toDate(c.updatedAt).toISOString(),
      };
    }),
  };
}

export async function confirmCharge({ db, spaceId, body, now = new Date() }) {
  const chargeId = needKey(body.chargeId, 'chargeId');
  const ref = db.doc(`spaces/${spaceId}/guestCharges/${chargeId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ApiError(404, 'charge_not_found', '금액 기록을 찾을 수 없습니다.');
    const { status } = snap.data();
    if (status === 'canceled') throw new ApiError(409, 'charge_canceled', '취소된 금액입니다.');
    if (status !== 'confirmed') tx.update(ref, { status: 'confirmed', updatedAt: Timestamp.fromDate(now) });
    return { chargeId, status: 'confirmed' };
  });
}
