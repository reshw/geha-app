// 앱 영수증 접수 (사진 판독 → 사용자 확인 → 등록)
//
// 흐름
//   scan    사진을 읽어 '접수 대기' 초안(receiptDrafts)을 만든다. 결제자는 사진만 올리고, 마무리는 다른 멤버가 해도 된다.
//   list/get/save/discard  접수 대기 목록·불러오기·임시저장·버리기
//   confirm 사용자가 확인한 줄·분담자를 받아 검증 후 등록한다. 초안 없이(증빙 없음) 올 수도 있다.
//
// 증빙 수준(receipt.evidence.level)
//   verified    사진 합계 = 등록 합계 (사진에 찍힌 합계)
//   unverified  사진은 있으나 합계를 못 읽었거나 다르거나 거래내역 합산
//   none        사진 없는 수기 접수
// MCP(AI 채팅) 경로의 "사진 대조 통과해야 등록" 규칙은 그대로이고, 이 경로는 사람이 앱에서 직접 확인하고 입력한다.
import { getDb, Timestamp, toDate } from '../mcp/db.js';
import { ToolError, resolveSpace, getMembers } from '../mcp/spaces.js';
import { randomToken } from '../mcp/tokens.js';
import { fetchImageHash } from '../mcp/verify.js';
import { groupLines, createReceipt, findDuplicateReceipt, resolveTargetWeek } from '../mcp/settlement.js';
import { notifyEmail } from '../mcp/drafts.js';
import { todayKst, isValidDateString, weekIdOf, formatWeekRange } from '../mcp/kst.js';
import { readReceiptImage, isCloudinaryImageUrl } from './scan.js';

const DRAFT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const CONFIRM_LOCK_MS = 2 * 60 * 1000;
const MAX_LINES = 100;
const MAX_WORK_BYTES = 60 * 1000;
const capSpace = () => Number(process.env.RECEIPT_SCAN_DAILY_SPACE) || 60;
const capUser = () => Number(process.env.RECEIPT_SCAN_DAILY_USER) || 30;

const draftRef = (id) => getDb().doc(`receiptDrafts/${id}`);
const iso = (v) => toDate(v)?.toISOString() || null;
const won = (n) => `${Number(n).toLocaleString('ko-KR')}원`;

function assertDraftId(id) {
  if (!/^[A-Za-z0-9_-]{6,40}$/.test(id || '')) throw new ToolError('접수 대기 건을 찾을 수 없습니다.');
}

// 요청한 사람이 스페이스 멤버인지 확인하고 멤버 목록을 돌려준다
async function context(userId, spaceId) {
  const space = await resolveSpace(String(userId), spaceId);
  const members = await getMembers(space.spaceId);
  const me = members.find((m) => m.userId === String(userId));
  if (!me) throw new ToolError('이 스페이스의 멤버가 아닙니다.');
  return { space, members, me };
}

const canManage = (me) => me.userType === 'manager' || me.userType === 'vice-manager';

function publicDraft(d, { full = false } = {}) {
  const scan = d.scan || null;
  const base = {
    draftId: d.draftId,
    spaceId: d.spaceId,
    status: d.status,
    imageUrl: d.imageUrl,
    uploadedBy: d.uploadedBy,
    uploadedByName: d.uploadedByName,
    payerId: d.payerId,
    payerName: d.payerName,
    createdAt: iso(d.createdAt),
    expiresAt: iso(d.expiresAt),
    hasWork: !!d.work,
    scanError: d.scanError || null,
    scanSummary: scan ? { kind: scan.kind, store: scan.store, date: scan.date, total: scan.total, lineCount: scan.lineItems.length, sumMatches: scan.sumMatches } : null,
  };
  return full ? { ...base, scan, work: d.work || null, workByName: d.workByName || null, workAt: iso(d.workAt) } : base;
}

async function loadOpenDraft(draftId, spaceId) {
  assertDraftId(draftId);
  const snap = await draftRef(draftId).get();
  if (!snap.exists) throw new ToolError('접수 대기 건을 찾을 수 없습니다.');
  const d = { draftId, ...snap.data() };
  if (d.spaceId !== spaceId) throw new ToolError('접수 대기 건을 찾을 수 없습니다.');
  if (d.status === 'done') throw new ToolError('이미 등록된 건입니다.');
  if (d.status === 'discarded') throw new ToolError('버려진 건입니다.');
  if (toDate(d.expiresAt) < new Date()) throw new ToolError('보관 기간(14일)이 지나 만료됐습니다. 사진을 다시 올려주세요.');
  return d;
}

// 하루 판독 횟수 제한 (스페이스·사용자별) — 판독은 건당 약 1원이지만 무제한 호출은 막는다
async function bumpScanCounter(spaceId, userId, now) {
  const db = getDb();
  const day = todayKst(now);
  const refs = [db.doc(`receiptScanCounters/${day}_s_${spaceId}`), db.doc(`receiptScanCounters/${day}_u_${userId}`)];
  const caps = [capSpace(), capUser()];
  const msgs = ['오늘 이 스페이스의 사진 판독 한도를 넘었습니다. 직접 입력으로 등록해주세요.', '오늘 사진 판독 한도를 넘었습니다. 직접 입력으로 등록해주세요.'];
  await db.runTransaction(async (tx) => {
    const snaps = await Promise.all(refs.map((r) => tx.get(r)));
    snaps.forEach((s, i) => {
      if ((s.data()?.count || 0) >= caps[i]) throw new ToolError(msgs[i]);
    });
    refs.forEach((r, i) => tx.set(r, { count: (snaps[i].data()?.count || 0) + 1, day }, { merge: true }));
  });
}

/** 사진을 읽어 접수 대기 초안을 만든다. 읽기에 실패해도 초안은 만들어 직접 입력으로 이어갈 수 있게 한다. */
export async function scanReceipt({ userId, spaceId, imageUrl, payerId, now = new Date() }) {
  if (!isCloudinaryImageUrl(imageUrl)) throw new ToolError('업로드된 영수증 사진 주소가 올바르지 않습니다.');
  const { space, members, me } = await context(userId, spaceId);
  const payer = payerId ? members.find((m) => m.userId === String(payerId)) : me;
  if (!payer) throw new ToolError('결제한 사람이 이 스페이스 멤버가 아닙니다.');

  const db = getDb();
  let imageSha256;
  try {
    imageSha256 = await fetchImageHash(imageUrl);
  } catch (e) {
    throw new ToolError(e.message);
  }
  if ((await db.doc(`mcpEvidence/${imageSha256}`).get()).exists) throw new ToolError('이미 등록에 쓰인 사진입니다.');

  // 같은 사진으로 대기 중인 건이 있으면 그걸 다시 보여준다 (중복 판독 방지)
  const same = await db.collection('receiptDrafts').where('spaceId', '==', space.spaceId).get();
  const existing = same.docs
    .map((d) => ({ draftId: d.id, ...d.data() }))
    .find((d) => d.status === 'open' && d.imageSha256 === imageSha256 && toDate(d.expiresAt) > now);
  if (existing) return { draft: publicDraft(existing, { full: true }), reused: true };

  await bumpScanCounter(space.spaceId, me.userId, now);

  let scan = null;
  let scanError = null;
  try {
    scan = await readReceiptImage(imageUrl);
  } catch (e) {
    if (!(e instanceof ToolError)) console.error('영수증 판독 오류:', e);
    scanError = e instanceof ToolError ? e.message : '사진을 읽지 못했습니다. 직접 입력으로 이어서 등록할 수 있습니다.';
  }

  const draftId = randomToken(12);
  const doc = {
    spaceId: space.spaceId,
    spaceName: space.name,
    uploadedBy: me.userId,
    uploadedByName: me.displayName,
    payerId: payer.userId,
    payerName: payer.displayName,
    imageUrl,
    imageSha256,
    status: 'open',
    scan,
    scanError,
    work: null,
    createdAt: Timestamp.fromDate(now),
    expiresAt: Timestamp.fromDate(new Date(now.getTime() + DRAFT_TTL_MS)),
  };
  await draftRef(draftId).set(doc);
  return { draft: publicDraft({ draftId, ...doc }, { full: true }), reused: false };
}

export async function listDrafts({ userId, spaceId, now = new Date() }) {
  const { space } = await context(userId, spaceId);
  const snap = await getDb().collection('receiptDrafts').where('spaceId', '==', space.spaceId).get();
  const drafts = snap.docs
    .map((d) => ({ draftId: d.id, ...d.data() }))
    .filter((d) => d.status === 'open' && toDate(d.expiresAt) > now)
    .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
  return { drafts: drafts.map((d) => publicDraft(d)) };
}

export async function getDraft({ userId, spaceId, draftId }) {
  const { space } = await context(userId, spaceId);
  const d = await loadOpenDraft(draftId, space.spaceId);
  return { draft: publicDraft(d, { full: true }) };
}

/** 작업 중인 상태를 임시저장한다 (다른 사람이 이어받을 수 있다). 금액·합계 검증은 confirm 에서 한다. */
export async function saveWork({ userId, spaceId, draftId, work, payerId }) {
  const { space, members, me } = await context(userId, spaceId);
  const d = await loadOpenDraft(draftId, space.spaceId);
  if (!work || typeof work !== 'object' || Array.isArray(work)) throw new ToolError('저장할 내용이 올바르지 않습니다.');
  if (Buffer.byteLength(JSON.stringify(work)) > MAX_WORK_BYTES) throw new ToolError('저장할 내용이 너무 큽니다.');
  const updates = { work, workBy: me.userId, workByName: me.displayName, workAt: Timestamp.now() };
  if (payerId) {
    const payer = members.find((m) => m.userId === String(payerId));
    if (!payer) throw new ToolError('결제한 사람이 이 스페이스 멤버가 아닙니다.');
    Object.assign(updates, { payerId: payer.userId, payerName: payer.displayName });
  }
  await draftRef(d.draftId).update(updates);
  return { ok: true };
}

export async function discardDraft({ userId, spaceId, draftId }) {
  const { space, me } = await context(userId, spaceId);
  const d = await loadOpenDraft(draftId, space.spaceId);
  if (![d.uploadedBy, d.payerId].includes(me.userId) && !canManage(me)) throw new ToolError('올린 사람, 결제한 사람, 매니저만 버릴 수 있습니다.');
  await draftRef(d.draftId).update({ status: 'discarded', discardedBy: me.userId, discardedAt: Timestamp.now() });
  return { ok: true };
}

/**
 * 줄 검증. 통과하면 저장할 모양(items·lineItems)을 돌려준다.
 *  - 모든 줄 금액 합계 = 영수증 합계 (제외한 줄 포함)
 *  - 정산에 넣는 줄(excluded 아님)은 분담자가 1명 이상, 모두 이 스페이스 멤버
 * @param lines [{ name, quantity, unitPrice, amount, splitAmong, excluded, origin }]
 */
export function validateScanLines({ lines, receiptTotal, usedDate, memberIds, now = new Date() }) {
  if (!isValidDateString(usedDate)) throw new ToolError(`사용일 형식이 잘못됐습니다 (YYYY-MM-DD): ${usedDate}`);
  if (usedDate > todayKst(now)) throw new ToolError(`사용일(${usedDate})이 오늘(${todayKst(now)})보다 뒤입니다.`);
  if (!Number.isInteger(receiptTotal) || receiptTotal <= 0) throw new ToolError('영수증 합계(최종 결제금액)는 양의 정수여야 합니다.');
  if (!Array.isArray(lines) || !lines.length) throw new ToolError('품목이 비어 있습니다.');
  if (lines.length > MAX_LINES) throw new ToolError(`품목은 ${MAX_LINES}줄까지 가능합니다.`);

  const clean = lines.map((raw, i) => {
    const no = i + 1;
    const name = String(raw?.name ?? '').trim().slice(0, 60);
    if (!name) throw new ToolError(`${no}번째 줄의 품목명이 비어 있습니다.`);
    const amount = raw.amount;
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 100000000) throw new ToolError(`${no}번째 줄(${name}) 금액은 0이 아닌 정수여야 합니다. 할인은 음수로 입력하세요.`);
    const quantity = Number.isInteger(raw.quantity) && raw.quantity > 0 ? raw.quantity : null;
    const unitPrice = Number.isInteger(raw.unitPrice) ? raw.unitPrice : null;
    const excluded = !!raw.excluded;
    const splitAmong = [...new Set((raw.splitAmong || []).map(String))];
    if (!excluded) {
      if (!splitAmong.length) throw new ToolError(`${no}번째 줄(${name})의 분담자가 없습니다. 정산에서 뺄 줄이면 "정산 제외"로 두세요.`);
      const stranger = splitAmong.find((id) => !memberIds.includes(id));
      if (stranger) throw new ToolError(`${no}번째 줄(${name})에 이 스페이스 멤버가 아닌 분담자가 있습니다.`);
    }
    return { name, quantity, unitPrice, amount, excluded, splitAmong, origin: raw.origin === 'scan' ? 'scan' : 'manual' };
  });

  const sum = clean.reduce((s, l) => s + l.amount, 0);
  if (sum !== receiptTotal) {
    const diff = receiptTotal - sum;
    throw new ToolError(`줄 금액 합계(${won(sum)})가 영수증 합계(${won(receiptTotal)})와 ${won(Math.abs(diff))} ${diff > 0 ? '모자랍니다' : '넘칩니다'}.`);
  }

  const included = clean.filter((l) => !l.excluded);
  if (!included.length) throw new ToolError('정산할 줄이 없습니다. 모든 줄이 정산 제외로 되어 있습니다.');
  const grouped = groupLines(included.map((l) => ({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount, splitAmong: l.splitAmong })));
  const bad = grouped.items.find((it) => it.amount <= 0);
  if (bad) throw new ToolError(`분담자가 같은 줄끼리 묶은 금액이 0 이하입니다 (${bad.itemName}). 할인 줄의 분담자를 할인받은 품목과 같게 해주세요.`);

  let k = 0;
  const lineItems = clean.map((l) => {
    if (l.excluded) return { name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount, group: null, excluded: true, origin: l.origin };
    return { ...grouped.lineItems[k++], excluded: false, origin: l.origin };
  });
  return { items: grouped.items, lineItems, includedTotal: grouped.items.reduce((s, it) => s + it.amount, 0) };
}

function evidenceLevel(draft, receiptTotal) {
  if (!draft) return 'none';
  const scan = draft.scan;
  if (scan && scan.total != null && !scan.derivedTotal && scan.total === receiptTotal) return 'verified';
  return 'unverified';
}

/**
 * 확정 등록.
 * @param p { userId, spaceId, draftId?, usedDate, store, memo, paidBy, receiptTotal, lines, allowDuplicate, origin }
 * @returns { status: 'done'|'duplicate', ... }
 */
export async function confirmReceipt(p) {
  const now = p.now || new Date();
  const { space, members, me } = await context(p.userId, p.spaceId);
  const payer = members.find((m) => m.userId === String(p.paidBy ?? me.userId));
  if (!payer) throw new ToolError('결제한 사람이 이 스페이스 멤버가 아닙니다.');

  const checked = validateScanLines({ lines: p.lines, receiptTotal: p.receiptTotal, usedDate: p.usedDate, memberIds: members.map((m) => m.userId), now });

  const db = getDb();
  let draft = null;
  if (p.draftId) {
    assertDraftId(p.draftId);
    const ref = draftRef(p.draftId);
    // 같은 건을 두 번 눌러도 한 번만 등록되게 잠근다
    const locked = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists || snap.data().spaceId !== space.spaceId) return { error: '접수 대기 건을 찾을 수 없습니다.' };
      const d = snap.data();
      if (d.status === 'done') return { error: '이미 등록된 건입니다.' };
      if (d.status === 'discarded') return { error: '버려진 건입니다.' };
      if (toDate(d.expiresAt) < now) return { error: '보관 기간(14일)이 지나 만료됐습니다.' };
      if (d.status === 'confirming' && now - toDate(d.confirmingSince) < CONFIRM_LOCK_MS) return { error: '등록 중입니다. 잠시 후 확인해주세요.' };
      tx.update(ref, { status: 'confirming', confirmingSince: Timestamp.fromDate(now) });
      return { draft: { draftId: p.draftId, ...d } };
    });
    if (locked.error) throw new ToolError(locked.error);
    draft = locked.draft;
  }

  const unlock = async () => { if (draft) await draftRef(draft.draftId).update({ status: 'open', confirmingSince: null }); };

  try {
    if (draft && (await db.doc(`mcpEvidence/${draft.imageSha256}`).get()).exists) throw new ToolError('이미 등록에 쓰인 사진입니다.');

    if (!p.allowDuplicate) {
      const target = await resolveTargetWeek(space.spaceId, p.usedDate, now);
      const dup = await findDuplicateReceipt(space.spaceId, [weekIdOf(p.usedDate), target.targetWeekId], { belongsToDate: p.usedDate, receiptTotal: p.receiptTotal });
      if (dup) {
        await unlock();
        return {
          status: 'duplicate',
          message: `같은 날짜·금액(${won(p.receiptTotal)}) 영수증이 이미 ${formatWeekRange(dup.weekId)} 정산에 있습니다 (${dup.receipt.paidByName}, ${dup.receipt.store || dup.receipt.memo || '메모 없음'}).`,
        };
      }
    }

    const level = evidenceLevel(draft, p.receiptTotal);
    const scan = draft?.scan || null;
    const warnings = [];
    if (scan?.date && scan.date !== p.usedDate) warnings.push(`사진의 날짜(${scan.date})와 사용일(${p.usedDate})이 다릅니다.`);
    if (scan?.total != null && scan.total !== p.receiptTotal) warnings.push(`사진 합계(${won(scan.total)})와 등록 합계(${won(p.receiptTotal)})가 다릅니다.`);
    const evidence = {
      level,
      imageSha256: draft?.imageSha256 || null,
      draftId: draft?.draftId || null,
      verifiedAt: Timestamp.fromDate(now),
      photoTotal: scan?.total ?? null,
      read: scan ? { kind: scan.kind, store: scan.store, date: scan.date, total: scan.total, derivedTotal: !!scan.derivedTotal, model: scan.model } : null,
      warnings,
    };

    const saved = await createReceipt(space.spaceId, {
      submittedBy: me.userId,
      submittedByName: me.displayName,
      paidBy: payer.userId,
      paidByName: payer.displayName,
      memo: String(p.memo || '').trim().slice(0, 200),
      store: String(p.store || '').trim().slice(0, 60),
      imageUrl: draft?.imageUrl || '',
      items: checked.items,
      lineItems: checked.lineItems,
      receiptTotal: p.receiptTotal,
      belongsToDate: p.usedDate,
      evidence,
      source: draft ? 'scan' : 'manual',
    }, now);

    const result = { type: 'settlement', receiptId: saved.receiptId, weekId: saved.weekId, weekRange: formatWeekRange(saved.weekId), carriedOver: saved.carriedOver, evidenceLevel: level };
    if (draft) {
      await db.doc(`mcpEvidence/${draft.imageSha256}`).set({ spaceId: space.spaceId, draftId: draft.draftId, at: Timestamp.fromDate(now), result });
      await draftRef(draft.draftId).update({ status: 'done', confirmingSince: null, result, doneBy: me.userId, doneAt: Timestamp.fromDate(now) });
    }
    await notifyEmail(p.origin, space.spaceId, 'settlement', {
      paidByName: payer.displayName,
      submittedByName: me.displayName,
      submittedAt: now,
      totalAmount: checked.includedTotal,
      items: checked.items,
      memo: p.store || p.memo,
      imageUrl: draft?.imageUrl || '',
    });
    return { status: 'done', message: '등록됐습니다.', warnings, ...result };
  } catch (e) {
    await unlock().catch(() => {});
    throw e;
  }
}
