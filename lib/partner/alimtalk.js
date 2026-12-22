// 게스트에게 보내는 알림톡 (NHN Cloud). 둘 다 이미 승인된 템플릿이라 문구를 바꾸지 않는다.
//   접수: JH8639 게스트 예약 안내      정산: JH8638_V2 정산 안내(내실분, 주주용을 빌려 씀)
// 발송 실패는 요청 실패가 아니다. { sent, reason? } 로 돌려주고, 전화번호·계좌는 로그에 남기지 않는다.
import { buildEntryGuide, ENTRY_GUIDE_TEXT_MAX } from '../../src/utils/entryGuide.js';
import { normalizePhone } from './common.js';
import { makeInviteToken } from './guestLink.js';

export const MAX_ALIMTALK_PER_GUEST = 5;

const won = (n) => n.toLocaleString('ko-KR');
const notSent = (reason) => ({ sent: false, reason });

export const guestAccount = (space) =>
  space.accountBank && space.accountNumber && space.accountHolder
    ? { bank: space.accountBank, number: space.accountNumber, holder: space.accountHolder }
    : null;

const isEnabled = async (db, spaceId) => (await db.doc(`spaces/${spaceId}/settings/alimtalk`).get()).data()?.enabled === true;

async function managerPhone(db, spaceId) {
  const snap = await db.collection(`spaces/${spaceId}/assignedUsers`).where('userType', '==', 'manager').get();
  for (const member of snap.docs) {
    const user = await db.doc(`users/${member.id}`).get();
    const phone = normalizePhone(user.data()?.phoneNumber);
    if (phone) return phone;
  }
  return null;
}

async function send(templateCode, phone, params) {
  const { NHN_APPKEY, NHN_SECRET_KEY, NHN_API_URL, NHN_SENDER_KEY } = process.env;
  if (!NHN_APPKEY || !NHN_SECRET_KEY || !NHN_API_URL || !NHN_SENDER_KEY) return notSent('not_configured');
  try {
    const res = await fetch(`${NHN_API_URL}/alimtalk/v2.3/appkeys/${NHN_APPKEY}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Secret-Key': NHN_SECRET_KEY },
      body: JSON.stringify({
        senderKey: NHN_SENDER_KEY,
        templateCode,
        recipientList: [{ recipientNo: phone, templateParameter: params }],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.json().catch(() => ({}));
    // NHN 은 거절도 HTTP 200 으로 주므로 수신자별 결과까지 본다
    const result = body.message?.sendResults?.[0];
    if (res.ok && body.header?.isSuccessful !== false && (result?.resultCode ?? 0) === 0) return { sent: true };
    console.error('알림톡 발송 거절:', templateCode, res.status, body.header?.resultMessage, result?.resultMessage);
  } catch (e) {
    console.error('알림톡 발송 오류:', templateCode, e.message);
  }
  return notSent('send_failed');
}

/** 접수(예약 안내) 알림톡 */
export async function sendBooked({ db, spaceId, space, guest, checkInKey, checkOutKey, nights, stay }) {
  if (!(await isEnabled(db, spaceId))) return notSent('alimtalk_disabled');
  const account = guestAccount(space);
  if (!account) return notSent('account_not_set'); // 다른 방 계좌가 나가지 않게 기본값을 쓰지 않는다
  return send(process.env.NHN_TEMPLATE_GUEST_CONFIRM_V2 || 'JH8639', guest.phone, {
    성명: guest.name,
    라운지명: space.name || '라운지',
    입실일: checkInKey,
    퇴실일: checkOutKey,
    박수: String(nights),
    일수: String(nights + 1),
    비용: won(stay.amount),
    단가: String(stay.pricePerNight / 10000),
    은행명: account.bank,
    계좌번호: account.number,
    예금주: account.holder,
    출입안내: buildEntryGuide(space, guest.phone).slice(0, ENTRY_GUIDE_TEXT_MAX),
  });
}

/** 정산 결과 알림톡 */
export async function sendCharge({ db, spaceId, space, reservationId, reservation, amount }) {
  if (!(await isEnabled(db, spaceId))) return notSent('alimtalk_disabled');
  const phone = normalizePhone(reservation.phone);
  if (!phone) return notSent('phone_missing');
  const contact = await managerPhone(db, spaceId);
  if (!contact) return notSent('manager_phone_missing');
  const account = guestAccount(space);
  return send(process.env.NHN_TEMPLATE_GUEST_CHARGE || 'JH8638_V2', phone, {
    성명: reservation.name,
    라운지명: space.name || '라운지',
    정산금액: won(amount),
    납부금액: '0',
    사용금액: won(amount),
    매니저연락처: contact,
    은행명: account.bank,
    계좌번호: account.number,
    예금주명: account.holder,
    주차: makeInviteToken(spaceId, reservationId), // 버튼 → /settlement?week=<토큰> → 초대장
  });
}
