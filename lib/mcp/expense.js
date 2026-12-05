// 공금(운영비) 서버 로직 — src/services/expenseService.js 를 Admin SDK 로 옮긴 것
import { getDb, Timestamp, toDate } from './db.js';
import { ToolError } from './spaces.js';
import { expenseIdNow, todayKst, isValidDateString, dateToKstString } from './kst.js';

const expensePath = (spaceId) => `spaces/${spaceId}/Expense`;

// 지출 품목 검증: 단가 × 수량 합계가 영수증 합계와 같아야 한다
export function validateExpenseItems({ items, receiptTotal, usedDate, now = new Date() }) {
  if (!isValidDateString(usedDate)) throw new ToolError(`used_date 형식이 잘못됐습니다 (YYYY-MM-DD): ${usedDate}`);
  if (usedDate > todayKst(now)) throw new ToolError(`사용일(${usedDate})이 오늘(${todayKst(now)})보다 뒤입니다.`);
  if (!Number.isInteger(receiptTotal) || receiptTotal <= 0) throw new ToolError('receipt_total 은 영수증에 찍힌 최종 결제금액(양의 정수)이어야 합니다.');
  if (!items.length) throw new ToolError('items 가 비어 있습니다. 영수증의 품목을 한 줄씩 모두 넣어주세요.');

  const cleaned = items.map((item, i) => {
    const no = i + 1;
    if (!item.name?.trim()) throw new ToolError(`${no}번째 품목명이 비어 있습니다.`);
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) throw new ToolError(`${no}번째(${item.name}) 수량은 1 이상의 정수여야 합니다.`);
    if (!Number.isInteger(item.unit_price) || item.unit_price === 0) throw new ToolError(`${no}번째(${item.name}) 단가는 0이 아닌 정수여야 합니다. 할인은 음수 단가로 넣어주세요.`);
    return {
      itemName: item.name.trim(),
      itemPrice: item.unit_price,
      itemQty: item.quantity,
      itemSpec: (item.spec || '').trim(),
      total: item.unit_price * item.quantity,
    };
  });

  const sum = cleaned.reduce((s, it) => s + it.total, 0);
  if (sum !== receiptTotal) {
    throw new ToolError(`품목 합계(${sum.toLocaleString('ko-KR')})가 영수증 합계(${receiptTotal.toLocaleString('ko-KR')})와 ${(receiptTotal - sum).toLocaleString('ko-KR')}원 차이 납니다. 빠진 품목·할인을 영수증에서 다시 확인해주세요.`);
  }
  return cleaned;
}

// 확정 저장 (사진 대조 통과 후)
export async function createExpense(spaceId, data, now = new Date()) {
  const db = getDb();
  let expenseId = expenseIdNow(now);
  let ref = db.doc(`${expensePath(spaceId)}/${expenseId}`);
  // 앱은 분 단위 ID 라 같은 분에 두 건이면 덮어쓴다. 서버는 겹치면 접미사를 붙인다.
  if ((await ref.get()).exists) {
    expenseId = `${expenseId}-${Math.random().toString(36).slice(2, 6)}`;
    ref = db.doc(`${expensePath(spaceId)}/${expenseId}`);
  }

  const doc = {
    type: data.type,
    transactionType: 'manual',
    userId: data.userId,
    userName: data.userName,
    // 앱은 new Date('YYYY-MM-DD')(UTC 자정 = 09:00 KST)로 저장하므로 똑같이 맞춘다
    usedAt: Timestamp.fromDate(new Date(`${data.usedDate}T00:00:00Z`)),
    createdAt: Timestamp.fromDate(now),
    memo: data.memo || '',
    imageUrl: data.imageUrl,
    approved: false,
    status: 'pending',
    approvedAt: null,
    approvedBy: null,
    approvedByName: null,
    rejectedAt: null,
    rejectedBy: null,
    rejectedByName: null,
    rejectionReason: null,
    store: data.store || '',
    source: 'mcp',
    evidence: data.evidence || null,
  };

  if (data.type === 'income') {
    doc.itemName = data.itemName;
    doc.totalAmount = data.amount;
  } else {
    doc.items = data.items;
    doc.totalAmount = data.items.reduce((s, it) => s + it.total, 0);
    doc.receiptTotal = data.receiptTotal;
  }

  await ref.set(doc);
  return { expenseId, expense: doc };
}

export async function listExpenses(spaceId) {
  const snap = await getDb().collection(expensePath(spaceId)).get();
  return snap.docs
    .map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0));
}

// 앱 getBalance 와 같음: 승인된 입금 - 승인된 지출
export function summarizeBalance(expenses) {
  const approved = expenses.filter(e => e.status === 'approved');
  const totalIncome = approved.filter(e => e.type === 'income').reduce((s, e) => s + (e.totalAmount || 0), 0);
  const totalExpense = approved.filter(e => e.type === 'expense' || !e.type).reduce((s, e) => s + (e.totalAmount || 0), 0);
  return { totalIncome, totalExpense, balance: totalIncome - totalExpense };
}

export const expenseSummary = (e) => ({
  expenseId: e.id,
  type: e.type || 'expense',
  status: e.status,
  usedDate: dateToKstString(toDate(e.usedAt)),
  requester: e.userName,
  title: e.type === 'income' ? e.itemName : (e.items?.map(it => it.itemName).join(', ') || ''),
  store: e.store || '',
  totalAmount: e.totalAmount || 0,
  rejectionReason: e.rejectionReason || undefined,
});

// 같은 날짜·합계 청구가 이미 있는지 (반려 건 제외)
export async function findDuplicateExpense(spaceId, { type, usedDate, amount }) {
  const expenses = await listExpenses(spaceId);
  return expenses.find(e => (e.type || 'expense') === type
    && e.status !== 'rejected'
    && dateToKstString(toDate(e.usedAt)) === usedDate
    && (e.receiptTotal ?? e.totalAmount) === amount) || null;
}
