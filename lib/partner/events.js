// loungeap → cardio 알림. 먼저 partnerEvents 에 적고 보내므로, 실패해도 정기 작업이 다시 보낸다.
// 받는 쪽은 eventId 로 중복을 거른다.
import crypto from 'node:crypto';
import { Timestamp } from '../mcp/db.js';

const MAX_ATTEMPTS = 6;
const IN_FLIGHT_MS = 60 * 1000;

const target = () => {
  const { CARDIO_PARTNER_URL, CARDIO_PARTNER_SECRET } = process.env;
  return CARDIO_PARTNER_URL && CARDIO_PARTNER_SECRET
    ? { url: `${CARDIO_PARTNER_URL.replace(/\/+$/, '')}/api/partner/lounge/guest-event`, secret: CARDIO_PARTNER_SECRET }
    : null;
};

/** 다른 변경과 같은 트랜잭션에서 적는다. @returns 문서 ref */
export function queueEvent(tx, db, payload, now = new Date()) {
  const eventId = `lg-evt-${crypto.randomUUID()}`;
  const ref = db.doc(`partnerEvents/${eventId}`);
  tx.set(ref, {
    status: 'pending',
    attempts: 0,
    createdAt: Timestamp.fromDate(now),
    payload: { eventId, ...payload, at: now.toISOString() },
  });
  return ref;
}

/** 한 건 보내기. 던지지 않는다. */
export async function deliverEvent(ref) {
  const to = target();
  if (!to) return false; // 설정 전에는 횟수를 쓰지 않고 쌓아 둔다
  const event = (await ref.get()).data();
  if (!event || event.status !== 'pending') return false;
  let error = '';
  try {
    const res = await fetch(to.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${to.secret}` },
      body: JSON.stringify(event.payload),
      signal: AbortSignal.timeout(5000),
      redirect: 'error', // 비밀 값을 다른 주소로 넘기지 않는다
    });
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = e.message;
  }
  const attempts = event.attempts + 1;
  const status = !error ? 'sent' : attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  await ref.update({ attempts, status, lastError: error, updatedAt: Timestamp.now() });
  if (error) console.error('cardio 알림 실패:', event.payload.eventId, attempts, error);
  return !error;
}

/** 정기 작업: 밀린 알림 다시 보내기 */
export async function retryEvents(db, now = new Date()) {
  if (!target()) return { configured: false, tried: 0, sent: 0 };
  const snap = await db.collection('partnerEvents').where('status', '==', 'pending').limit(50).get();
  const due = snap.docs.filter((d) => now - d.data().createdAt.toDate() > IN_FLIGHT_MS);
  const results = await Promise.all(due.map((d) => deliverEvent(d.ref)));
  return { configured: true, tried: due.length, sent: results.filter(Boolean).length };
}
