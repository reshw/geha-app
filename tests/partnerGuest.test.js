// 게스트 연결 API 테스트:  npm test
// 메모리 DB 와 가로챈 fetch 만 쓴다. 실제 Firestore·알림톡·cardio 에는 닿지 않는다.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDb } from './fakeFirestore.js';
import handler from '../api/partner/guest.js';
import { inviteInfo } from '../lib/partner/invite.js';
import { makeInviteToken } from '../lib/partner/guestLink.js';

const S = 'space1';
let db;
let calls;      // 밖으로 나간 요청
let respondNhn; // NHN 응답
let respondCardio;

Object.assign(process.env, {
  LOUNGE_PARTNER_WRITE_SECRET: 'test-write', LOUNGE_PARTNER_WRITE_SPACES: `${S},space2`,
  GUEST_LINK_SECRET: 'test-link-secret-0123456789', APP_BASE_URL: 'https://lounge.test', CRON_SECRET: 'test-cron',
  NHN_APPKEY: 'k', NHN_SECRET_KEY: 's', NHN_API_URL: 'https://nhn.test', NHN_SENDER_KEY: 'sender',
  CARDIO_PARTNER_URL: 'https://cardio.test/', CARDIO_PARTNER_SECRET: 'test-cardio',
});
delete process.env.NHN_TEMPLATE_GUEST_CONFIRM_V2;
console.error = () => {};

const day = (n) => new Date(Date.now() + 9 * 3600e3 + n * 864e5).toISOString().slice(0, 10);
const json = (status, body) => new Response(JSON.stringify(body), { status });

beforeEach(() => {
  calls = [];
  respondNhn = () => json(200, { header: { isSuccessful: true }, message: { sendResults: [{ resultCode: 0 }] } });
  respondCardio = () => json(200, { ok: true });
  globalThis.fetch = async (url, init) => {
    const call = { url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) };
    calls.push(call);
    if (call.url.startsWith('https://nhn.test')) return respondNhn();
    if (call.url.startsWith('https://cardio.test')) return respondCardio();
    throw new Error(`예상 못 한 요청 ${url}`);
  };
  db = createFakeDb({
    [`spaces/${S}`]: { name: '평창 아지트', accountBank: '카카오뱅크', accountNumber: '3333-00', accountHolder: '평창아지트', guestPricePerNight: 20000, entryGuideMode: 'phone_last4', entryGuideSuffix: '11*' },
    [`spaces/${S}/settings/alimtalk`]: { enabled: true },
    [`spaces/${S}/assignedUsers/m1`]: { userType: 'manager' },
    'users/m1': { phoneNumber: '+82 10-9999-8888' },
    'spaces/space2': { name: '계좌 없는 방' },
  });
  globalThis.__LOUNGE_TEST_DB__ = db;
});

async function api(method, path, { body, query = '', auth = 'Bearer test-write' } = {}) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, end(t) { this.text = t; } };
  await handler({ method, url: `/api/partner/guest?__p=${path}${query}`, headers: { authorization: auth }, body }, res);
  return { status: res.statusCode, ...JSON.parse(res.text) };
}
let seq = 0;
const guestBody = (over = {}) => ({
  requestId: `request-${seq += 1}`, spaceId: S, guest: { name: '박지민', phone: '010-1234-5678', gender: 'female' },
  checkIn: day(5), checkOut: day(7), host: { ref: 'host-uuid-1', displayName: '하늘' }, ...over,
});
const create = (over) => api('POST', '/api/partner/guests', { body: guestBody(over) });
const charge = (reservationId, over = {}) => api('POST', '/api/partner/guest-charges', {
  body: { spaceId: S, reservationId, chargeId: 'cardio-w52-1', amount: 17280, dueDate: day(9), lines: [{ label: '장보기', amount: 17280 }], ...over },
});
const invite = (action, token, extra) => api('POST', '/api/guest-invite', { auth: '', body: { action, token, ...extra } });
const nhn = () => calls.filter((c) => c.url.startsWith('https://nhn.test'));
const cardio = () => calls.filter((c) => c.url.startsWith('https://cardio.test'));

test('인증: 비밀이 없거나 틀리면 401, 허용 안 된 방은 403, 비밀 미설정은 500', async () => {
  assert.equal((await api('POST', '/api/partner/guests', { body: guestBody(), auth: '' })).status, 401);
  assert.equal((await api('POST', '/api/partner/guests', { body: guestBody(), auth: 'Bearer nope' })).status, 401);
  assert.equal((await create({ spaceId: 'other' })).code, 'space_not_allowed');
  const saved = process.env.LOUNGE_PARTNER_WRITE_SECRET;
  process.env.LOUNGE_PARTNER_WRITE_SECRET = '';
  assert.equal((await create()).status, 500);
  process.env.LOUNGE_PARTNER_WRITE_SECRET = saved;
  assert.equal((await api('PUT', '/api/partner/guests')).status, 405);
  assert.equal((await api('POST', '/api/partner/nothing')).status, 404);
  assert.equal(calls.length, 0);
});

test('게스트 생성: 예약·달력 집계·이력을 남기고 접수 알림톡을 보낸다', async () => {
  const r = await create();
  assert.equal(r.status, 200);
  assert.deepEqual(r.stay, { amount: 40000, pricePerNight: 20000 });
  assert.deepEqual(r.alimtalk, { sent: true });
  const saved = db.store.get(`spaces/${S}/reserves/${r.reservationId}`);
  assert.equal(saved.phone, '01012345678');
  assert.equal(saved.source, 'cardio');
  assert.equal(saved.checkIn.toDate().toISOString(), new Date(`${day(5)}T00:00:00+09:00`).toISOString());
  assert.equal(db.store.get(`spaces/${S}/dailyStats/${day(5)}`).femaleCount, 1);
  assert.equal(db.store.get(`spaces/${S}/dailyStats/${day(6)}`).guestCount, 1);
  assert.equal(db.store.has(`spaces/${S}/dailyStats/${day(7)}`), false);
  assert.equal([...db.store.keys()].some((k) => k.includes('/Expense/')), false, '입금 기록은 만들지 않는다');
  const sent = nhn()[0].body;
  assert.equal(sent.templateCode, 'JH8639');
  const p = sent.recipientList[0].templateParameter;
  assert.deepEqual([p.비용, p.단가, p.박수, p.일수], ['40,000', '2', '2', '3']);
  assert.match(p.출입안내, /567811\*/);
  assert.equal(JSON.stringify(r).includes('5678'), false, '응답에 전화번호를 돌려주지 않는다');
});

test('같은 requestId: 동시에 와도 한 번만 만들고 한 번만 보낸다', async () => {
  const body = guestBody();
  const [a, b] = await Promise.all([1, 2].map(() => api('POST', '/api/partner/guests', { body })));
  assert.equal(a.reservationId, b.reservationId);
  assert.equal(a.inviteUrl, b.inviteUrl);
  assert.equal(nhn().length, 1);
  assert.deepEqual([a.replayed, b.replayed].sort(), [false, true]);
  const later = await api('POST', '/api/partner/guests', { body });
  assert.deepEqual([later.replayed, later.alimtalk], [true, { sent: true }]);
  assert.equal((await api('POST', '/api/partner/guests', { body: { ...body, checkOut: day(8) } })).code, 'request_conflict');
});

test('같은 번호로 날짜가 겹치면 409, 이어지는 날짜는 된다', async () => {
  const first = await create();
  const dup = await create({ guest: { name: '박지민', phone: '+82 10 1234 5678' }, checkIn: day(6), checkOut: day(8) });
  assert.deepEqual([dup.status, dup.code, dup.detail.reservationId], [409, 'duplicate_guest', first.reservationId]);
  assert.equal((await create({ checkIn: day(6), checkOut: day(6) })).code, 'duplicate_guest');
  assert.equal((await create({ checkIn: day(7), checkOut: day(8) })).status, 200);
});

test('입력 검사', async () => {
  for (const over of [
    { checkIn: '2026-02-30' }, { checkIn: day(7), checkOut: day(5) }, { checkIn: day(-3), checkOut: day(-1) },
    { checkOut: day(90) }, { guest: { name: '박지민', phone: '02-123-4567' } }, { guest: { name: ' ', phone: '01012345678' } },
    { host: { displayName: '하늘' } }, { pricePerNight: -1 }, { requestId: 'x' },
  ]) assert.equal((await create(over)).status, 400, JSON.stringify(over));
  assert.equal((await api('POST', '/api/partner/guests', { body: 'not json' })).status, 400);
  assert.equal(nhn().length, 0);
});

test('당일치기는 0원, 하루 30명을 넘으면 429', async () => {
  const trip = await create({ checkOut: day(5) });
  assert.deepEqual([trip.isDayTrip, trip.stay.amount], [true, 0]);
  for (let i = 1; i < 30; i += 1) assert.equal((await create({ guest: { name: 'g', phone: `010${20000000 + i}` } })).status, 200);
  assert.equal((await create({ guest: { name: 'g', phone: '01030000000' } })).status, 429);
});

test('알림톡이 안 나가도 예약은 되고 이유를 알려 준다', async () => {
  respondNhn = () => json(200, { header: { isSuccessful: true }, message: { sendResults: [{ resultCode: -1013, resultMessage: 'x' }] } });
  assert.deepEqual((await create()).alimtalk, { sent: false, reason: 'send_failed' });
  db.store.set(`spaces/${S}/settings/alimtalk`, { enabled: false });
  assert.deepEqual((await create({ guest: { name: 'b', phone: '01022223333' } })).alimtalk, { sent: false, reason: 'alimtalk_disabled' });
  db.store.set('spaces/space2/settings/alimtalk', { enabled: true });
  assert.deepEqual((await create({ spaceId: 'space2' })).alimtalk, { sent: false, reason: 'account_not_set' });
});

test('정산 금액: 승인된 템플릿 값으로 보내고, 같은 내용은 다시 안 보내고, 고칠 때만 amend', async () => {
  const { reservationId } = await create();
  const r = await charge(reservationId, { displayName: '다른이름' });
  assert.deepEqual([r.status, r.alimtalk.sent, r.nameMismatch], ['pending', true, true]);
  const sent = nhn()[1].body;
  assert.equal(sent.templateCode, 'JH8638_V2');
  const p = sent.recipientList[0].templateParameter;
  assert.deepEqual([p.정산금액, p.납부금액, p.사용금액, p.매니저연락처], ['17,280', '0', '17,280', '01099998888']);
  assert.equal(p.주차, makeInviteToken(S, reservationId));

  assert.equal((await charge(reservationId)).replayed, true);
  assert.equal(nhn().length, 2);
  const lines = [{ label: '장보기', amount: 20000 }];
  assert.equal((await charge(reservationId, { amount: 20000, lines })).code, 'charge_conflict');
  assert.equal((await charge(reservationId, { amount: 20000, lines, amend: true })).alimtalk.sent, true);
  assert.equal((await charge(reservationId, { amount: 20000, lines, amend: true })).replayed, true);
  assert.equal(nhn().length, 3);
});

test('숙박비 청구(notify:false)는 저장만 하고, 한 예약에 알림톡은 5통까지', async () => {
  const { reservationId } = await create();
  const stay = await charge(reservationId, { chargeId: `cardio-stay-${reservationId}`, amount: 40000, lines: [{ label: '숙박', amount: 40000 }], notify: false });
  assert.deepEqual(stay.alimtalk, { sent: false, reason: 'not_requested' });
  assert.equal(nhn().length, 1);
  const results = [];
  for (let i = 0; i < 5; i += 1) results.push((await charge(reservationId, { chargeId: `cardio-many-${i}` })).alimtalk);
  assert.equal(results.filter((a) => a.sent).length, 4);
  assert.deepEqual(results[4], { sent: false, reason: 'limit_reached' });
});

test('정산 금액 오류들', async () => {
  const { reservationId } = await create();
  assert.equal((await charge(reservationId, { amount: 1000 })).code, 'lines_mismatch');
  assert.equal((await charge(reservationId, { amount: 0, lines: [] })).status, 400);
  assert.equal((await charge(reservationId, { dueDate: undefined })).status, 400);
  assert.equal((await charge('no-such')).code, 'reservation_not_found');
  assert.equal((await charge(reservationId, { spaceId: 'space2' })).code, 'account_not_set');
  db.store.set(`spaces/${S}/reserves/app1`, { type: 'guest', status: 'active', name: '앱에서 넣음' });
  assert.equal((await charge('app1')).code, 'not_partner_reservation');
  assert.equal((await api('POST', '/api/partner/guests/cancel', { body: { spaceId: S, reservationId: 'app1' } })).code, 'not_partner_reservation');
});

test('초대장 → 보냈어요 → cardio 알림 → 확인', async () => {
  const { reservationId, inviteUrl } = await create();
  const token = new URL(inviteUrl).searchParams.get('t');
  await charge(reservationId);
  const info = await invite('info', token);
  assert.deepEqual([info.spaceName, info.hostName, info.nights, info.account.number], ['평창 아지트', '하늘', 2, '3333-00']);
  assert.equal(JSON.stringify(info).includes('01012345678'), false);
  assert.equal(JSON.stringify(info).includes('host-uuid-1'), false);

  await invite('opened', token);
  await invite('opened', token);
  assert.equal(cardio().length, 1);

  assert.equal((await invite('paid', token, { charges: [{ chargeId: 'cardio-w52-1', amount: 17280 }] })).ok, true);
  await invite('paid', token, { charges: [{ chargeId: 'cardio-w52-1', amount: 17280 }] });
  assert.equal(cardio().length, 2, '두 번 눌러도 한 번만 알린다');
  const event = cardio()[1];
  assert.equal(event.url, 'https://cardio.test/api/partner/lounge/guest-event');
  assert.equal(event.auth, 'Bearer test-cardio');
  assert.deepEqual([event.body.event, event.body.hostRef, event.body.amount, event.body.chargeIds], ['guest_marked_paid', 'host-uuid-1', 17280, ['cardio-w52-1']]);

  const list = await api('GET', '/api/partner/guest-charges', { query: `&space=${S}&reservation=${reservationId}` });
  assert.equal(list.charges[0].status, 'guest_paid');
  assert.equal((await api('GET', '/api/partner/guest-charges', { query: `&space=${S}&since=${encodeURIComponent(new Date(Date.now() - 6e4).toISOString())}` })).charges.length, 1);
  assert.equal((await api('GET', '/api/partner/guest-charges', { query: `&space=${S}` })).status, 400);

  assert.equal((await api('POST', '/api/partner/guest-charges/confirm', { body: { spaceId: S, chargeId: 'cardio-w52-1' } })).status, 'confirmed');
  const after = await invite('info', token);
  assert.deepEqual([after.charges[0].status, after.account], ['confirmed', null]);
});

test("'보냈어요'는 화면에 보인 금액만 바꾼다", async () => {
  const { reservationId } = await create();
  await charge(reservationId);
  await charge(reservationId, { chargeId: 'cardio-w53-1' });
  await invite('paid', makeInviteToken(S, reservationId), { charges: [{ chargeId: 'cardio-w52-1', amount: 17280 }] });
  assert.equal(db.store.get(`spaces/${S}/guestCharges/cardio-w53-1`).status, 'pending');
});

test('보는 사이 금액이 고쳐졌으면 아무것도 바꾸지 않고 409, 새 금액으로 누르면 된다', async () => {
  const { reservationId } = await create();
  const token = makeInviteToken(S, reservationId);
  await charge(reservationId);
  await charge(reservationId, { chargeId: 'cardio-w53-1' });
  await charge(reservationId, { amount: 25000, lines: [{ label: '장보기', amount: 25000 }], amend: true });
  const seen = (amount) => ({ charges: [{ chargeId: 'cardio-w52-1', amount }, { chargeId: 'cardio-w53-1', amount: 17280 }] });
  const r = await invite('paid', token, seen(17280));
  assert.deepEqual([r.status, r.code], [409, 'amount_changed']);
  for (const id of ['cardio-w52-1', 'cardio-w53-1']) assert.equal(db.store.get(`spaces/${S}/guestCharges/${id}`).status, 'pending');
  assert.equal(cardio().length, 0);
  assert.equal((await invite('paid', token, seen(25000))).ok, true);
  assert.equal(cardio()[0].body.amount, 42280);
  assert.equal((await invite('paid', token, {})).status, 400);
});

test('cardio 가 응답하지 않으면 게스트에게는 성공, 정기 작업이 최대 6번 시도', async () => {
  const { reservationId } = await create();
  await charge(reservationId);
  respondCardio = () => json(503, {});
  assert.equal((await invite('paid', makeInviteToken(S, reservationId), { charges: [{ chargeId: 'cardio-w52-1', amount: 17280 }] })).ok, true);
  const [path, event] = [...db.store].find(([k]) => k.startsWith('partnerEvents/'));
  assert.deepEqual([event.status, event.attempts], ['pending', 1]);
  const retry = () => api('GET', '/api/guest-events-retry', { auth: 'Bearer test-cron' });
  assert.equal((await retry()).tried, 0, '방금 보낸 것은 건너뛴다');
  const { Timestamp } = await import('firebase-admin/firestore');
  db.store.get(path).createdAt = Timestamp.fromMillis(Date.now() - 3600e3);
  for (let i = 0; i < 7; i += 1) await retry();
  assert.deepEqual([db.store.get(path).status, db.store.get(path).attempts], ['failed', 6]);
  assert.equal((await api('GET', '/api/guest-events-retry', { auth: '' })).status, 401);
});

test('취소: 집계를 되돌리고, 안 보낸 금액은 취소, 보낸 금액은 알려 준다', async () => {
  const { reservationId } = await create();
  const token = makeInviteToken(S, reservationId);
  await charge(reservationId);
  await charge(reservationId, { chargeId: 'cardio-w53-1' });
  await invite('paid', token, { charges: [{ chargeId: 'cardio-w52-1', amount: 17280 }] });
  const cancel = () => api('POST', '/api/partner/guests/cancel', { body: { spaceId: S, reservationId } });
  for (let i = 0; i < 2; i += 1) assert.deepEqual((await cancel()).paidChargeIds, ['cardio-w52-1']);
  assert.equal(db.store.get(`spaces/${S}/dailyStats/${day(5)}`).guestCount, 0);
  assert.equal(db.store.get(`spaces/${S}/guestCharges/cardio-w53-1`).status, 'canceled');
  const info = await invite('info', token);
  assert.deepEqual([info.status, info.code, info.detail.hostName], [410, 'canceled', '하늘']);
  assert.equal((await charge(reservationId, { chargeId: 'cardio-w54-1' })).code, 'reservation_canceled');
  assert.equal((await create()).status, 200, '취소한 날짜에는 다시 넣을 수 있다');
});

test('링크: 서명이 틀리거나 다른 예약이면 똑같이 invalid_link', async () => {
  const { reservationId } = await create();
  const token = makeInviteToken(S, reservationId);
  const tail = token.endsWith('A') ? 'B' : 'A';
  for (const t of ['', null, 'g.a.b', token.slice(0, -1) + tail, token.replace(reservationId, 'other'), makeInviteToken(S, 'no-such')]) {
    const r = await invite('info', t);
    assert.deepEqual([r.status, r.code, r.detail], [404, 'invalid_link', undefined]);
  }
  assert.equal((await invite('constructor', token)).status, 400);
});

test('닫히는 때: 퇴실 14일 뒤. 안 보낸 금액이 있으면 열려 있고, 출입 안내는 퇴실 다음 날부터 숨긴다', async () => {
  const { reservationId } = await create();
  const token = makeInviteToken(S, reservationId);
  const at = (n) => new Date(Date.now() + n * 864e5);
  assert.ok((await inviteInfo({ db, token, now: at(0) })).entryGuide);
  assert.ok((await inviteInfo({ db, token, now: at(7) })).entryGuide);
  assert.equal((await inviteInfo({ db, token, now: at(8) })).entryGuide, null);
  await assert.rejects(inviteInfo({ db, token, now: at(23) }), { code: 'expired' });
  await charge(reservationId);
  assert.equal((await inviteInfo({ db, token, now: at(23) })).charges.length, 1);
});
