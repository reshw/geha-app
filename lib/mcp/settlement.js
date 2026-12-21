// 정산(영수증 1/n) 서버 로직 — src/services/settlementService.js 를 Admin SDK + KST 기준으로 옮긴 것.
// 정산 계산 방식(항목별 1/n 올림, balance = 낸 돈 - 부담액)은 앱과 같아야 한다.
import { getDb, Timestamp, toDate } from './db.js';
import { ToolError } from './spaces.js';
import { todayKst, weekIdOf, weekBounds, formatWeekRange, receiptIdNow, isValidDateString } from './kst.js';

const settlementPath = (spaceId, weekId) => `spaces/${spaceId}/settlement/${weekId}`;
const receiptsPath = (spaceId, weekId) => `${settlementPath(spaceId, weekId)}/receipts`;

// 앱 notificationService.normalizePhoneNumber 와 같음
export function normalizePhoneNumber(phone) {
  if (!phone) return null;
  let cleaned = String(phone).replace(/[\s\-+]/g, '');
  if (cleaned.startsWith('82')) cleaned = '0' + cleaned.slice(2);
  if (cleaned.length === 11 && cleaned.startsWith('010')) {
    return `${cleaned.slice(0, 3)}-${cleaned.slice(3, 7)}-${cleaned.slice(7)}`;
  }
  return null;
}

export async function getWeekSettlement(spaceId, weekId) {
  const snap = await getDb().doc(settlementPath(spaceId, weekId)).get();
  return snap.exists ? { weekId, ...snap.data() } : null;
}

// 귀속 주차보다 뒤(오늘 주차까지)에 접수완료(settled)된 주차가 있으면 암묵적으로 마감된 것으로 본다
export async function isImplicitlyClosed(spaceId, weekId, now = new Date()) {
  const currentWeekId = weekIdOf(todayKst(now));
  const snap = await getDb().collection(`spaces/${spaceId}/settlement`).where('status', '==', 'settled').get();
  return snap.docs.some(d => d.id > weekId && d.id <= currentWeekId);
}

// 귀속일 → 실제로 들어갈 주차. 귀속 주차가 마감(명시/암묵)됐으면 이번 주, 이번 주도 마감이면 다음 주.
export async function resolveTargetWeek(spaceId, belongsToDate, now = new Date()) {
  const belongsToWeekId = weekIdOf(belongsToDate);
  const belongs = await getWeekSettlement(spaceId, belongsToWeekId);
  const closed = belongs?.status === 'settled' || await isImplicitlyClosed(spaceId, belongsToWeekId, now);

  if (!closed) return { belongsToWeekId, targetWeekId: belongsToWeekId, carriedOver: false };

  const today = todayKst(now);
  const currentWeekId = weekIdOf(today);
  const current = await getWeekSettlement(spaceId, currentWeekId);
  if (current?.status === 'settled') {
    const nextWeekId = weekIdOf(addDaysSimple(today, 7));
    return { belongsToWeekId, targetWeekId: nextWeekId, carriedOver: true };
  }
  return { belongsToWeekId, targetWeekId: currentWeekId, carriedOver: true };
}

const addDaysSimple = (str, days) => {
  const [y, m, d] = str.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`;
};

// 주차 문서가 없으면 앱과 같은 모양으로 만든다 (status·weekStart 가 있어야 목록·자동마감에 잡힌다)
async function ensureSettlementDoc(spaceId, weekId) {
  const ref = getDb().doc(settlementPath(spaceId, weekId));
  const snap = await ref.get();
  if (snap.exists) return;
  const { start, end } = weekBounds(weekId);
  await ref.set({
    weekId,
    weekStart: Timestamp.fromDate(start),
    weekEnd: Timestamp.fromDate(end),
    status: 'active',
    createdAt: Timestamp.now(),
    settledAt: null,
    participants: {},
    totalAmount: 0,
  });
}

// 주차 참여자·잔액 다시 계산 (앱 updateSettlementCalculation 과 같은 결과)
export async function recalcSettlement(spaceId, weekId) {
  const db = getDb();
  const [membersSnap, receiptsSnap] = await Promise.all([
    db.collection(`spaces/${spaceId}/assignedUsers`).get().catch(() => ({ docs: [] })),
    db.collection(receiptsPath(spaceId, weekId)).get(),
  ]);

  const memberMap = {};
  membersSnap.docs.forEach(d => { memberMap[d.id] = { displayName: d.data()?.displayName }; });

  const participants = {};
  let totalAmount = 0;
  const ensure = (userId, fallbackName) => {
    if (!participants[userId]) {
      participants[userId] = {
        name: memberMap[userId]?.displayName || fallbackName || userId,
        totalPaid: 0,
        totalOwed: 0,
        balance: 0,
        phone: null,
      };
    }
    return participants[userId];
  };

  receiptsSnap.docs.forEach((d) => {
    const receipt = d.data();
    totalAmount += receipt.totalAmount;
    ensure(receipt.paidBy, receipt.paidByName).totalPaid += receipt.totalAmount;
    (receipt.items || []).forEach(item => {
      item.splitAmong.forEach(userId => { ensure(userId).totalOwed += item.perPerson; });
    });
  });

  Object.values(participants).forEach(p => { p.balance = p.totalPaid - p.totalOwed; });

  await Promise.all(Object.keys(participants).map(async (userId) => {
    try {
      const userSnap = await db.doc(`users/${userId}`).get();
      if (userSnap.exists) participants[userId].phone = normalizePhoneNumber(userSnap.data()?.phoneNumber);
    } catch (e) {
      console.error('전화번호 조회 실패:', userId, e.message);
    }
  }));

  await db.doc(settlementPath(spaceId, weekId)).set({ participants, totalAmount, updatedAt: Timestamp.now() }, { merge: true });
  return participants;
}

/**
 * 영수증 줄(lineItems) → 정산 항목(items)
 * 분담자가 같은 줄끼리 한 항목으로 묶는다. 항목 금액은 줄 금액 합, 1인당은 앱과 같이 올림.
 * @param lines [{ name, quantity, unitPrice, amount, splitAmong: [userId] }]
 */
export function groupLines(lines) {
  const groups = [];
  const keyOf = (ids) => [...ids].sort().join(',');
  const lineItems = lines.map((line) => {
    const key = keyOf(line.splitAmong);
    let index = groups.findIndex(g => g.key === key);
    if (index === -1) {
      groups.push({ key, splitAmong: line.splitAmong, names: [], amount: 0 });
      index = groups.length - 1;
    }
    const g = groups[index];
    if (line.amount > 0) g.names.push(line.name);
    g.amount += line.amount;
    return {
      name: line.name,
      quantity: line.quantity ?? null,
      unitPrice: line.unitPrice ?? null,
      amount: line.amount,
      group: index,
    };
  });

  const items = groups.map((g) => {
    const names = g.names.length ? g.names : ['할인'];
    return {
      itemName: names.length === 1 ? names[0] : `${names[0]} 외 ${names.length - 1}건`,
      amount: g.amount,
      splitAmong: g.splitAmong,
      perPerson: Math.ceil(g.amount / g.splitAmong.length),
    };
  });
  return { items, lineItems };
}

/**
 * 영수증 입력 검증. 통과하면 저장할 모양으로 돌려준다.
 * 품목 합계가 영수증 합계와 정확히 같아야 한다 — "대충 한 줄" 등록을 막는 핵심 검사.
 */
export function validateReceiptLines({ lines, receiptTotal, usedDate, now = new Date() }) {
  if (!isValidDateString(usedDate)) throw new ToolError(`used_date 형식이 잘못됐습니다 (YYYY-MM-DD): ${usedDate}`);
  if (usedDate > todayKst(now)) throw new ToolError(`사용일(${usedDate})이 오늘(${todayKst(now)})보다 뒤입니다.`);
  if (!Number.isInteger(receiptTotal) || receiptTotal <= 0) throw new ToolError('receipt_total 은 영수증에 찍힌 최종 결제금액(양의 정수)이어야 합니다.');
  if (!lines.length) throw new ToolError('line_items 가 비어 있습니다. 영수증의 품목을 한 줄씩 모두 넣어주세요.');

  lines.forEach((line, i) => {
    const no = i + 1;
    if (!line.name?.trim()) throw new ToolError(`${no}번째 줄의 품목명이 비어 있습니다.`);
    if (!Number.isInteger(line.amount) || line.amount === 0) throw new ToolError(`${no}번째 줄(${line.name}) 금액은 0이 아닌 정수여야 합니다. 할인은 음수로 넣어주세요.`);
    if (line.quantity != null && line.unitPrice != null && line.quantity * line.unitPrice !== line.amount && line.amount > 0) {
      throw new ToolError(`${no}번째 줄(${line.name}): 단가 ${line.unitPrice} × 수량 ${line.quantity} = ${line.quantity * line.unitPrice} 인데 금액이 ${line.amount} 입니다. 영수증을 다시 확인해주세요.`);
    }
    if (!line.splitAmong.length) throw new ToolError(`${no}번째 줄(${line.name})의 분담자가 없습니다.`);
  });

  const sum = lines.reduce((s, l) => s + l.amount, 0);
  if (sum !== receiptTotal) {
    throw new ToolError(`품목 금액 합계(${sum.toLocaleString('ko-KR')})가 영수증 합계(${receiptTotal.toLocaleString('ko-KR')})와 ${(receiptTotal - sum).toLocaleString('ko-KR')}원 차이 납니다. 빠진 품목·할인·봉투값 등을 영수증에서 다시 확인해주세요.`);
  }

  const grouped = groupLines(lines);
  const bad = grouped.items.find(it => it.amount <= 0);
  if (bad) throw new ToolError(`분담자가 같은 줄끼리 묶은 금액이 0 이하입니다(${bad.itemName}). 할인 줄의 분담자를 할인받은 품목과 같게 넣어주세요.`);
  return grouped;
}

// 확정 저장. 사진 대조를 통과한 초안에서만 부른다.
export async function createReceipt(spaceId, data, now = new Date()) {
  const db = getDb();
  const { belongsToWeekId, targetWeekId, carriedOver } = await resolveTargetWeek(spaceId, data.belongsToDate, now);

  let receiptId = receiptIdNow(now);
  let ref = db.doc(`${receiptsPath(spaceId, targetWeekId)}/${receiptId}`);
  if ((await ref.get()).exists) {
    receiptId = `${receiptId}-${Math.random().toString(36).slice(2, 6)}`;
    ref = db.doc(`${receiptsPath(spaceId, targetWeekId)}/${receiptId}`);
  }

  const totalAmount = data.items.reduce((s, it) => s + it.amount, 0);
  const receipt = {
    id: receiptId,
    submittedBy: data.submittedBy,
    submittedByName: data.submittedByName,
    paidBy: data.paidBy,
    paidByName: data.paidByName,
    createdAt: Timestamp.fromDate(now),
    belongsToDate: data.belongsToDate,
    belongsToWeekId,
    memo: data.memo || '',
    imageUrl: data.imageUrl,
    items: data.items,
    totalAmount,
    // MCP 로 받은 영수증 원본 정보
    store: data.store || '',
    lineItems: data.lineItems,
    receiptTotal: data.receiptTotal,
    source: data.source || 'mcp',
    evidence: data.evidence || null,
  };

  await ensureSettlementDoc(spaceId, targetWeekId);
  await ref.set(receipt);
  await recalcSettlement(spaceId, targetWeekId);
  return { receiptId, weekId: targetWeekId, belongsToWeekId, carriedOver, receipt };
}

export async function getWeekReceipts(spaceId, weekId) {
  const snap = await getDb().collection(receiptsPath(spaceId, weekId)).get();
  const receipts = snap.docs.map(d => ({ id: d.id, ...d.data() }));
  receipts.sort((a, b) => {
    const da = a.belongsToDate || '';
    const dbb = b.belongsToDate || '';
    if (da !== dbb) return dbb.localeCompare(da);
    return (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0);
  });
  return receipts;
}

export async function getReceipt(spaceId, weekId, receiptId) {
  const snap = await getDb().doc(`${receiptsPath(spaceId, weekId)}/${receiptId}`).get();
  if (!snap.exists) throw new ToolError(`영수증을 찾을 수 없습니다: ${weekId}/${receiptId}`);
  return { id: snap.id, ...snap.data() };
}

// 영수증을 다른 주차로 옮길 수 있는지 (앱 checkReceiptMove 와 같음)
export async function checkReceiptMove(spaceId, fromWeekId, toWeekId, now = new Date()) {
  if (fromWeekId === toWeekId) return { ok: true };
  const [from, to] = await Promise.all([getWeekSettlement(spaceId, fromWeekId), getWeekSettlement(spaceId, toWeekId)]);
  if (from?.status === 'settled') {
    return { ok: false, reason: `이 영수증이 속한 ${formatWeekRange(fromWeekId)} 정산은 이미 접수완료되어 다른 날짜로 옮길 수 없습니다.` };
  }
  if (to?.status === 'settled' || await isImplicitlyClosed(spaceId, toWeekId, now)) {
    return { ok: false, reason: `${formatWeekRange(toWeekId)} 정산은 접수완료/마감되어 옮길 수 없습니다. 다른 날짜를 선택해주세요.` };
  }
  return { ok: true };
}

// 금액은 바꾸지 않는 수정: 돈 낸 사람, 사용처 메모, 사용일(주차 이동), 분담자
export async function updateReceipt(spaceId, weekId, receiptId, changes, now = new Date()) {
  const db = getDb();
  const ref = db.doc(`${receiptsPath(spaceId, weekId)}/${receiptId}`);
  const snap = await ref.get();
  if (!snap.exists) throw new ToolError('영수증을 찾을 수 없습니다.');
  const current = snap.data();

  const week = await getWeekSettlement(spaceId, weekId);
  if (week?.status === 'settled') {
    throw new ToolError(`${formatWeekRange(weekId)} 정산은 접수완료되어 수정할 수 없습니다.`);
  }

  const updates = { updatedAt: Timestamp.fromDate(now) };
  if (changes.paidBy) Object.assign(updates, { paidBy: changes.paidBy, paidByName: changes.paidByName });
  if (changes.memo !== undefined) updates.memo = changes.memo;
  if (changes.items) Object.assign(updates, { items: changes.items, totalAmount: changes.items.reduce((s, it) => s + it.amount, 0) });
  if (changes.lineItems) updates.lineItems = changes.lineItems;

  let targetWeekId = weekId;
  if (changes.belongsToDate && changes.belongsToDate !== current.belongsToDate) {
    if (!isValidDateString(changes.belongsToDate)) throw new ToolError(`used_date 형식이 잘못됐습니다: ${changes.belongsToDate}`);
    const newWeekId = weekIdOf(changes.belongsToDate);
    updates.belongsToDate = changes.belongsToDate;
    updates.belongsToWeekId = newWeekId;
    if (newWeekId !== weekId) {
      const check = await checkReceiptMove(spaceId, weekId, newWeekId, now);
      if (!check.ok) throw new ToolError(check.reason);
      targetWeekId = newWeekId;
    }
  }

  if (targetWeekId === weekId) {
    await ref.update(updates);
    await recalcSettlement(spaceId, weekId);
    return { moved: false, weekId, receiptId };
  }

  let newId = receiptId;
  let newRef = db.doc(`${receiptsPath(spaceId, targetWeekId)}/${newId}`);
  if ((await newRef.get()).exists) {
    newId = `${receiptId}-m${Date.now() % 1000}`;
    newRef = db.doc(`${receiptsPath(spaceId, targetWeekId)}/${newId}`);
  }
  await ensureSettlementDoc(spaceId, targetWeekId);
  const batch = db.batch();
  batch.set(newRef, { ...current, ...updates, id: newId });
  batch.delete(ref);
  await batch.commit();
  await recalcSettlement(spaceId, weekId);
  await recalcSettlement(spaceId, targetWeekId);
  return { moved: true, weekId: targetWeekId, receiptId: newId };
}

export async function deleteReceipt(spaceId, weekId, receiptId) {
  const week = await getWeekSettlement(spaceId, weekId);
  if (week?.status === 'settled') {
    throw new ToolError(`${formatWeekRange(weekId)} 정산은 접수완료되어 영수증을 삭제할 수 없습니다. 매니저에게 문의해주세요.`);
  }
  await getDb().doc(`${receiptsPath(spaceId, weekId)}/${receiptId}`).delete();
  await recalcSettlement(spaceId, weekId);
}

// 같은 주차에 같은 가게·날짜·합계 영수증이 이미 있는지 (같은 영수증 중복 제출 방지)
export async function findDuplicateReceipt(spaceId, weekIds, { belongsToDate, receiptTotal }) {
  for (const weekId of [...new Set(weekIds)]) {
    const receipts = await getWeekReceipts(spaceId, weekId);
    const dup = receipts.find(r => r.belongsToDate === belongsToDate && (r.receiptTotal ?? r.totalAmount) === receiptTotal);
    if (dup) return { weekId, receipt: dup };
  }
  return null;
}
