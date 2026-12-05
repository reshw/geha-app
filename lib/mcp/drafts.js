// 초안 → 증빙 사진 대조 → 확정
// MCP 도구는 초안(mcpDrafts)만 만든다. 사용자가 업로드 링크에서 사진을 올리고 대조를 통과해야 정산·공금에 들어간다.
import { getDb, Timestamp, toDate } from './db.js';
import { ToolError } from './spaces.js';
import { hmac, safeEqual, randomToken } from './tokens.js';
import { verifyEvidence } from './verify.js';
import { createReceipt, findDuplicateReceipt, resolveTargetWeek } from './settlement.js';
import { createExpense, findDuplicateExpense } from './expense.js';
import { weekIdOf, formatWeekRange } from './kst.js';

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
const VERIFY_LOCK_MS = 2 * 60 * 1000;

export const uploadUrl = (origin, draftId) => `${origin}/r/${draftId}?t=${hmac(draftId)}`;
export const checkUploadToken = (draftId, t) => !!t && safeEqual(t, hmac(draftId));

const draftRef = (draftId) => getDb().doc(`mcpDrafts/${draftId}`);

export async function createDraft({ kind, space, user, payload }) {
  const draftId = randomToken(12);
  const now = new Date();
  await draftRef(draftId).set({
    kind,
    spaceId: space.spaceId,
    spaceName: space.name,
    userId: user.id,
    userName: user.displayName,
    status: 'pending',
    payload,
    createdAt: Timestamp.fromDate(now),
    expiresAt: Timestamp.fromDate(new Date(now.getTime() + DRAFT_TTL_MS)),
    lastCheck: null,
    result: null,
  });
  return draftId;
}

export async function getDraft(draftId) {
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(draftId || '')) return null;
  const snap = await draftRef(draftId).get();
  if (!snap.exists) return null;
  const d = { draftId, ...snap.data() };
  if (d.status === 'pending' && toDate(d.expiresAt) < new Date()) d.status = 'expired';
  return d;
}

export async function getOwnDraft(draftId, userId) {
  const d = await getDraft(draftId);
  if (!d || d.userId !== userId) throw new ToolError(`초안을 찾을 수 없습니다: ${draftId}`);
  return d;
}

export async function cancelDraft(draftId, userId) {
  const d = await getOwnDraft(draftId, userId);
  if (d.status === 'done') throw new ToolError('이미 등록된 초안입니다. 등록된 영수증을 지우려면 delete_settlement_receipt 를 쓰세요.');
  await draftRef(draftId).update({ status: 'canceled' });
}

export async function listOwnDrafts(userId) {
  const snap = await getDb().collection('mcpDrafts').where('userId', '==', userId).get();
  const now = new Date();
  return snap.docs
    .map(d => ({ draftId: d.id, ...d.data() }))
    .map(d => (d.status === 'pending' && toDate(d.expiresAt) < now ? { ...d, status: 'expired' } : d))
    .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
}

const DRAFT_AMOUNT = (d) => (d.kind === 'income' ? d.payload.amount : d.payload.receiptTotal);

// 사진 URL 은 이 앱의 Cloudinary 계정에 올라간 것만 받는다
export function isOurCloudinaryUrl(url) {
  const cloud = process.env.VITE_CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === 'res.cloudinary.com' && u.pathname.startsWith(`/${cloud}/image/upload/`);
  } catch {
    return false;
  }
}

/**
 * 증빙 사진을 붙여 확정한다.
 * @returns { status: 'done'|'rejected'|'busy'|'closed', message, reasons?, warnings?, result? }
 */
export async function submitEvidence(draftId, imageUrl, { origin, now = new Date() } = {}) {
  const db = getDb();
  const ref = draftRef(draftId);

  // 동시에 두 번 눌러도 한 번만 처리되게 잠근다
  const lock = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { status: 'closed', message: '초안을 찾을 수 없습니다.' };
    const d = snap.data();
    if (d.status === 'done') return { status: 'closed', message: '이미 등록됐습니다.', result: d.result };
    if (d.status === 'canceled') return { status: 'closed', message: '취소된 초안입니다.' };
    if (toDate(d.expiresAt) < now) return { status: 'closed', message: '24시간이 지나 만료됐습니다. AI에게 다시 등록해달라고 해주세요.' };
    if (d.status === 'verifying' && now - toDate(d.verifyingSince) < VERIFY_LOCK_MS) return { status: 'busy', message: '확인 중입니다. 잠시 후 새로고침해주세요.' };
    tx.update(ref, { status: 'verifying', verifyingSince: Timestamp.fromDate(now) });
    return { draft: { draftId, ...d } };
  });
  if (!lock.draft) return lock;
  const draft = lock.draft;
  const p = draft.payload;

  const fail = async (reasons, warnings = [], read = null) => {
    await ref.update({ status: 'pending', verifyingSince: null, lastCheck: { at: Timestamp.fromDate(now), ok: false, reasons, warnings, read, imageUrl } });
    return { status: 'rejected', message: '사진이 등록 내용과 맞지 않아 등록하지 않았습니다.', reasons, warnings };
  };

  let check;
  try {
    check = await verifyEvidence(imageUrl, {
      kind: draft.kind,
      usedDate: p.usedDate,
      amount: DRAFT_AMOUNT(draft),
      store: p.store,
      lineAmounts: draft.kind === 'settlement' ? p.lineItems.map(l => l.amount) : draft.kind === 'expense' ? p.items.map(i => i.total) : [],
    });
  } catch (e) {
    console.error('증빙 확인 실패:', e);
    await ref.update({ status: 'pending', verifyingSince: null });
    return { status: 'rejected', message: '사진을 확인하지 못했습니다. 잠시 후 다시 올려주세요.', reasons: [e.message] };
  }
  if (!check.ok) return fail(check.reasons, check.warnings, check.read);

  // 같은 사진 재사용 방지
  const evidenceRef = db.doc(`mcpEvidence/${check.imageSha256}`);
  if ((await evidenceRef.get()).exists) return fail(['이미 다른 등록에 쓰인 사진입니다.'], check.warnings, check.read);

  // 같은 영수증 중복 등록 방지
  if (draft.kind === 'settlement') {
    const target = await resolveTargetWeek(draft.spaceId, p.usedDate, now);
    const dup = await findDuplicateReceipt(draft.spaceId, [weekIdOf(p.usedDate), target.targetWeekId], { belongsToDate: p.usedDate, receiptTotal: p.receiptTotal });
    if (dup) return fail([`같은 날짜·금액 영수증이 이미 ${formatWeekRange(dup.weekId)} 정산에 있습니다 (${dup.receipt.paidByName}, ${dup.receipt.store || dup.receipt.memo || ''}).`], check.warnings, check.read);
  } else {
    const dup = await findDuplicateExpense(draft.spaceId, { type: draft.kind, usedDate: p.usedDate, amount: DRAFT_AMOUNT(draft) });
    if (dup) return fail([`같은 날짜·금액 ${draft.kind === 'income' ? '입금' : '청구'}이 이미 있습니다 (${dup.userName}).`], check.warnings, check.read);
  }

  const evidence = { imageSha256: check.imageSha256, verifiedAt: Timestamp.fromDate(now), read: check.read, warnings: check.warnings, draftId };
  let result;
  if (draft.kind === 'settlement') {
    const saved = await createReceipt(draft.spaceId, {
      submittedBy: draft.userId,
      submittedByName: draft.userName,
      paidBy: p.paidBy,
      paidByName: p.paidByName,
      memo: p.memo,
      store: p.store,
      imageUrl,
      items: p.items,
      lineItems: p.lineItems,
      receiptTotal: p.receiptTotal,
      belongsToDate: p.usedDate,
      evidence,
    }, now);
    result = { type: 'settlement', receiptId: saved.receiptId, weekId: saved.weekId, weekRange: formatWeekRange(saved.weekId), carriedOver: saved.carriedOver };
    await notifyEmail(origin, draft.spaceId, 'settlement', {
      paidByName: p.paidByName, submittedByName: draft.userName, submittedAt: now, totalAmount: p.receiptTotal, items: p.items, memo: p.store || p.memo, imageUrl,
    });
  } else {
    const saved = await createExpense(draft.spaceId, {
      type: draft.kind,
      userId: draft.userId,
      userName: draft.userName,
      usedDate: p.usedDate,
      memo: p.memo,
      store: p.store,
      imageUrl,
      items: p.items,
      receiptTotal: p.receiptTotal,
      itemName: p.itemName,
      amount: p.amount,
      evidence,
    }, now);
    result = { type: draft.kind, expenseId: saved.expenseId };
    await notifyEmail(origin, draft.spaceId, draft.kind, {
      userName: draft.userName, usedAt: p.usedDate, createdAt: now, totalAmount: DRAFT_AMOUNT(draft), items: saved.expense.items, itemName: p.itemName, memo: p.memo, imageUrl,
    });
  }

  await evidenceRef.set({ spaceId: draft.spaceId, draftId, at: Timestamp.fromDate(now), result });
  await ref.update({ status: 'done', verifyingSince: null, result, lastCheck: { at: Timestamp.fromDate(now), ok: true, reasons: [], warnings: check.warnings, read: check.read, imageUrl } });
  return { status: 'done', message: '등록됐습니다.', warnings: check.warnings, result };
}

// 앱과 같은 이메일 알림 (설정에서 켠 경우만). 실패해도 등록은 유지.
async function notifyEmail(origin, spaceId, kind, data) {
  if (!origin || globalThis.__LOUNGE_TEST_DB__) return;
  try {
    const db = getDb();
    const settings = (await db.doc(`spaces/${spaceId}/settings/email`).get()).data() || {};
    const conf = kind === 'settlement' ? settings.settlement : settings.expense;
    if (!conf?.enabled || !conf.recipients?.length) return;
    const space = (await db.doc(`spaces/${spaceId}`).get()).data() || {};
    await fetch(`${origin}/api/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: kind === 'settlement' ? 'settlement' : kind,
        ...data,
        spaceName: space.name || '라운지',
        recipients: { to: conf.recipients[0], cc: conf.recipients.slice(1) },
      }),
    });
  } catch (e) {
    console.error('이메일 알림 실패 (등록은 완료):', e.message);
  }
}
