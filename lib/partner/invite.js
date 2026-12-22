// 게스트 초대장 화면(/g)이 부르는 동작. 서명 링크만으로 열리므로 이 예약에 관한 것만, 필요한 만큼만 내보낸다.
import { buildEntryGuide } from '../../src/utils/entryGuide.js';
import { Timestamp, toDate } from '../mcp/db.js';
import { toKstDateKey } from '../partnerOccupancy.js';
import { ApiError, bad } from './common.js';
import { guestAccount } from './alimtalk.js';
import { deliverEvent, queueEvent } from './events.js';
import { readInviteToken } from './guestLink.js';
import { isPartnerReservation } from './guests.js';

const OPEN_AFTER_CHECKOUT_MS = 14 * 24 * 60 * 60 * 1000;

// 서명이 틀린 것과 없는 예약을 구분해 알려 주지 않는다
const invalidLink = () => new ApiError(404, 'invalid_link', '링크가 맞지 않아요.');

async function load(db, token) {
  const link = readInviteToken(token);
  if (!link) throw invalidLink();
  const reserveRef = db.doc(`spaces/${link.spaceId}/reserves/${link.reservationId}`);
  const chargesQuery = db.collection(`spaces/${link.spaceId}/guestCharges`).where('reservationId', '==', link.reservationId);
  const [spaceSnap, reserveSnap, chargesSnap] = await Promise.all([db.doc(`spaces/${link.spaceId}`).get(), reserveRef.get(), chargesQuery.get()]);
  if (!spaceSnap.exists || !reserveSnap.exists || !isPartnerReservation(reserveSnap.data())) throw invalidLink();
  return { ...link, reserveRef, chargesQuery, space: spaceSnap.data(), reservation: reserveSnap.data(), charges: chargesSnap.docs };
}

export async function inviteInfo({ db, token, now = new Date() }) {
  const { space, reservation: r, charges } = await load(db, token);
  const hostName = r.hostDisplayName || '';
  if (r.status === 'canceled') throw new ApiError(410, 'canceled', '취소된 초대예요.', { hostName });

  const checkIn = toDate(r.checkIn);
  const checkOut = toDate(r.checkOut);
  const shown = charges
    .map((d) => ({ chargeId: d.id, ...d.data() }))
    .filter((c) => c.status !== 'canceled')
    .sort((a, b) => toDate(a.createdAt) - toDate(b.createdAt));
  const unpaid = shown.some((c) => c.status === 'pending');
  if (!unpaid && now.getTime() > checkOut.getTime() + OPEN_AFTER_CHECKOUT_MS) {
    throw new ApiError(410, 'expired', '기간이 끝났어요.', { hostName });
  }

  const checkOutKey = toKstDateKey(checkOut);
  return {
    spaceName: space.name || '',
    guestName: r.name,
    hostName,
    checkIn: toKstDateKey(checkIn),
    checkOut: checkOutKey,
    nights: r.nights,
    entryGuide: toKstDateKey(now) <= checkOutKey ? buildEntryGuide(space, r.phone) : null, // 퇴실 다음 날부터 숨김
    charges: shown.map((c) => ({
      chargeId: c.chargeId,
      amount: c.amount,
      dueDate: c.dueDate,
      status: c.status,
      lines: c.lines.length ? c.lines : [{ label: c.period || '이용 금액', amount: c.amount }],
    })),
    account: shown.some((c) => c.status !== 'confirmed') ? guestAccount(space) : null,
  };
}

/**
 * 화면에 보였던 금액만 '보냈다고 함'으로 바꾼다. 그 사이 새로 온 금액은 묶지 않고,
 * 보던 금액이 고쳐졌으면 아무것도 바꾸지 않고 409 를 준다 (본 적 없는 금액을 보냈다고 남기지 않게).
 * @param {{ chargeId: string, amount: number }[]} charges 화면이 보여 준 금액
 */
export async function markPaid({ db, token, charges, now = new Date() }) {
  const { spaceId, reservationId, reserveRef, chargesQuery } = await load(db, token);
  if (!Array.isArray(charges) || !charges.length) throw bad('charges 가 필요합니다.');
  const seen = new Map(charges.map((c) => [c?.chargeId, c?.amount]));
  const eventRef = await db.runTransaction(async (tx) => {
    const r = (await tx.get(reserveRef)).data();
    if (r.status === 'canceled') throw new ApiError(410, 'canceled', '취소된 초대예요.', { hostName: r.hostDisplayName || '' });
    const due = (await tx.get(chargesQuery)).docs.filter((d) => seen.has(d.id) && d.data().status === 'pending');
    if (!due.length) return null; // 두 번 눌렀거나 이미 확인됨
    if (due.some((d) => d.data().amount !== seen.get(d.id))) throw new ApiError(409, 'amount_changed', '금액이 바뀌었어요.');
    const at = Timestamp.fromDate(now);
    for (const d of due) tx.update(d.ref, { status: 'guest_paid', guestPaidAt: at, updatedAt: at });
    return queueEvent(tx, db, {
      event: 'guest_marked_paid',
      spaceId,
      reservationId,
      hostRef: r.partnerHostRef,
      chargeIds: due.map((d) => d.id),
      amount: due.reduce((sum, d) => sum + d.data().amount, 0),
    }, now);
  });
  if (eventRef) await deliverEvent(eventRef).catch((e) => console.error('cardio 알림 오류:', e.message));
  return { ok: true };
}

/** 초대장을 처음 열었을 때 한 번만 cardio 에 알린다 */
export async function markOpened({ db, token, now = new Date() }) {
  const { spaceId, reservationId, reserveRef } = await load(db, token);
  const eventRef = await db.runTransaction(async (tx) => {
    const r = (await tx.get(reserveRef)).data();
    if (r.inviteOpenedAt || r.status === 'canceled') return null;
    tx.update(reserveRef, { inviteOpenedAt: Timestamp.fromDate(now) });
    return queueEvent(tx, db, { event: 'invite_opened', spaceId, reservationId, hostRef: r.partnerHostRef }, now);
  });
  if (eventRef) await deliverEvent(eventRef).catch((e) => console.error('cardio 알림 오류:', e.message));
  return { ok: true };
}
