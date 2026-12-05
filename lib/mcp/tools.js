// MCP 도구 정의 — 정산(영수증 1/n)·공금(운영비) 기능을 AI 채팅에서 쓰게 한다.
// 쓰기 도구는 전부 "초안 + 사진 업로드 링크"만 만든다. 사진 대조를 통과해야 실제로 등록된다.
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toDate } from './db.js';
import { ToolError, getUser, getMySpaces, resolveSpace, getMembers, resolveMemberRef, resolveMemberRefs } from './spaces.js';
import { todayKst, weekIdOf, formatWeekRange, weekDates, isValidDateString, dateToKstString } from './kst.js';
import { getWeekSettlement, getWeekReceipts, getReceipt, validateReceiptLines, groupLines, updateReceipt, deleteReceipt } from './settlement.js';
import { validateExpenseItems, listExpenses, summarizeBalance, expenseSummary } from './expense.js';
import { createDraft, uploadUrl, getOwnDraft, listOwnDrafts, cancelDraft } from './drafts.js';

export const SERVER_INSTRUCTIONS = `라운지 앱의 정산(멤버끼리 영수증 1/n)과 공금(운영비 청구·입금)을 다루는 서버입니다.

등록 규칙:
- 영수증·이체 사진 없이 말로만 알려준 금액은 등록할 수 없습니다. 사진을 먼저 받으세요.
- 영수증 사진을 받으면 찍힌 품목 줄을 하나도 빼지 말고 모두 읽으세요(품목명·단가·수량·금액, 할인은 음수, 봉투값 포함). 품목 합계가 영수증 최종 결제금액과 정확히 같아야 서버가 받습니다.
- 누가 나눠 내는지(분담자)와 돈 낸 사람은 영수증에 없으니 사용자에게 물어보세요. 이름은 list_members 로 확인합니다.
- 생성 도구는 초안을 만들고 upload_url 을 돌려줍니다. 사용자가 그 링크에서 같은 사진을 올리면 서버가 사진의 합계·날짜를 직접 확인한 뒤에만 등록됩니다. 링크를 꼭 전달하세요.
- 등록 결과는 get_draft 로 확인합니다. 등록된 영수증의 금액은 바꿀 수 없고, 틀렸으면 삭제 후 다시 등록합니다.

정산과 공금의 차이: 정산은 멤버 개인 돈을 서로 나누는 것(create_settlement_receipt), 공금은 스페이스 운영비로 처리하는 것(create_expense_request)입니다. 어느 쪽인지 모호하면 물어보세요.`;

const spaceIdField = z.string().optional().describe('스페이스 ID 또는 이름. 가입한 스페이스가 하나면 생략');
const dateField = (what) => z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe(`${what} (YYYY-MM-DD, 한국 날짜)`);
const memberRef = z.string().describe('멤버 userId 또는 정확한 이름 (list_members 참고)');

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

const won = (n) => `${Number(n || 0).toLocaleString('ko-KR')}원`;

const ok = (summary, data) => ({
  content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
  structuredContent: data,
});

async function currentUser(authInfo) {
  const userId = authInfo?.extra?.userId;
  if (!userId) throw new ToolError('로그인 정보가 없습니다.');
  const user = await getUser(userId);
  if (!user) throw new ToolError('라운지 앱에 가입된 계정이 아닙니다.');
  return { ...user, displayName: user.displayName || user.realName || '사용자' };
}

function requireFinance(space) {
  if (!space.canUseFinance) throw new ToolError(`${space.name} 스페이스의 공금(재정 관리) 권한이 없습니다. (내 등급: ${space.userTypeLabel})`);
}

// 도구 핸들러 공통 래퍼: ToolError 는 AI 가 고칠 수 있게 isError 결과로, 그 외는 일반 오류 메시지로
const handler = (fn) => async (args, extra) => {
  try {
    const user = await currentUser(extra.authInfo);
    return await fn(args, user, extra);
  } catch (e) {
    if (!(e instanceof ToolError)) console.error('MCP 도구 오류:', e);
    return { isError: true, content: [{ type: 'text', text: e instanceof ToolError ? e.message : '서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' }] };
  }
};

const receiptBrief = (r, weekId, userId) => ({
  weekId,
  receiptId: r.id,
  usedDate: r.belongsToDate || dateToKstString(toDate(r.createdAt)),
  store: r.store || r.memo || '',
  total: r.totalAmount,
  paidBy: r.paidByName,
  submittedBy: r.submittedByName,
  itemCount: r.lineItems?.length || r.items?.length || 0,
  itemized: Array.isArray(r.lineItems),
  verifiedByPhoto: !!r.evidence,
  mine: r.submittedBy === userId,
});

function draftView(d, origin) {
  const view = {
    draftId: d.draftId,
    kind: d.kind,
    status: d.status,
    space: d.spaceName,
    usedDate: d.payload.usedDate,
    amount: d.kind === 'income' ? d.payload.amount : d.payload.receiptTotal,
    store: d.payload.store || d.payload.itemName || '',
  };
  if (d.status === 'pending') view.upload_url = uploadUrl(origin, d.draftId);
  if (d.lastCheck && !d.lastCheck.ok) view.lastRejection = { reasons: d.lastCheck.reasons, warnings: d.lastCheck.warnings };
  if (d.result) view.result = d.result;
  return view;
}

const STATUS_TEXT = {
  pending: '사진 업로드 대기',
  verifying: '사진 확인 중',
  done: '등록 완료',
  canceled: '취소됨',
  expired: '만료됨(24시간 경과)',
};

export function createMcpServer({ origin }) {
  const server = new McpServer(
    { name: 'lounge-settlement', title: '라운지 정산·공금', version: '1.0.0' },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // ---------- 조회 ----------

  server.registerTool('list_my_spaces', {
    title: '내 스페이스 목록',
    description: '내가 가입한 스페이스와 내 등급, 공금(재정) 권한 여부를 보여줍니다.',
    inputSchema: {},
    annotations: READ,
  }, handler(async (_args, user) => {
    const spaces = await getMySpaces(user.id);
    return ok(`${user.displayName}님의 스페이스 ${spaces.length}개`, { me: { userId: user.id, name: user.displayName }, spaces });
  }));

  server.registerTool('list_members', {
    title: '스페이스 멤버',
    description: '스페이스 멤버의 이름·userId·등급을 보여줍니다. 분담자나 돈 낸 사람을 지정하기 전에 이름을 확인할 때 씁니다.',
    inputSchema: { space_id: spaceIdField, query: z.string().optional().describe('이름 일부로 거르기') },
    annotations: READ,
  }, handler(async ({ space_id, query }, user) => {
    const space = await resolveSpace(user.id, space_id);
    let members = await getMembers(space.spaceId);
    if (query) members = members.filter(m => m.displayName.includes(query.trim()));
    return ok(`${space.name} 멤버 ${members.length}명`, {
      space: space.name,
      members: members.map(m => ({ userId: m.userId, name: m.displayName, type: m.userTypeLabel, isMe: m.userId === user.id })),
    });
  }));

  server.registerTool('get_settlement', {
    title: '주간 정산 현황',
    description: '한 주(월~일)의 정산 상태, 사람별 낸 돈·부담액·받을/낼 돈, 영수증 목록을 보여줍니다. 기본은 이번 주.',
    inputSchema: {
      space_id: spaceIdField,
      date: dateField('이 날짜가 속한 주').optional(),
      week_id: z.string().regex(/^\d{4}-W\d{2}$/).optional().describe('주차 ID (예: 2026-W49). date 대신'),
    },
    annotations: READ,
  }, handler(async ({ space_id, date, week_id }, user) => {
    const space = await resolveSpace(user.id, space_id);
    const weekId = week_id || weekIdOf(date || todayKst());
    const [settlement, receipts] = await Promise.all([getWeekSettlement(space.spaceId, weekId), getWeekReceipts(space.spaceId, weekId)]);
    const participants = Object.entries(settlement?.participants || {}).map(([userId, p]) => ({
      userId,
      name: p.name,
      paid: p.totalPaid,
      owed: p.totalOwed,
      balance: p.balance,
      meaning: p.balance > 0 ? `${won(p.balance)} 받을 돈` : p.balance < 0 ? `${won(-p.balance)} 낼 돈` : '정산 없음',
      paymentConfirmed: p.paymentConfirmed || false,
      transferCompleted: p.transferCompleted || false,
    }));
    const data = {
      space: space.name,
      weekId,
      range: `${weekDates(weekId).monday} ~ ${weekDates(weekId).sunday}`,
      status: settlement?.status === 'settled' ? '접수완료(마감)' : '접수중',
      allSettled: !!settlement?.allSettled,
      totalAmount: settlement?.totalAmount || 0,
      participants,
      receipts: receipts.map(r => receiptBrief(r, weekId, user.id)),
    };
    return ok(`${space.name} ${formatWeekRange(weekId)} 정산: ${data.status}, 영수증 ${receipts.length}건, 합계 ${won(data.totalAmount)}`, data);
  }));

  server.registerTool('get_settlement_receipt', {
    title: '정산 영수증 상세',
    description: '정산 영수증 한 건의 품목 줄, 분담자, 1인당 금액, 사진 주소를 보여줍니다.',
    inputSchema: { space_id: spaceIdField, week_id: z.string().regex(/^\d{4}-W\d{2}$/), receipt_id: z.string() },
    annotations: READ,
  }, handler(async ({ space_id, week_id, receipt_id }, user) => {
    const space = await resolveSpace(user.id, space_id);
    const [r, members] = await Promise.all([getReceipt(space.spaceId, week_id, receipt_id), getMembers(space.spaceId)]);
    const nameOf = (id) => members.find(m => m.userId === id)?.displayName || id;
    const data = {
      ...receiptBrief(r, week_id, user.id),
      imageUrl: r.imageUrl,
      memo: r.memo,
      receiptTotal: r.receiptTotal ?? r.totalAmount,
      splitGroups: (r.items || []).map((it, i) => ({
        group: i + 1,
        itemName: it.itemName,
        amount: it.amount,
        perPerson: it.perPerson,
        splitAmong: it.splitAmong.map(nameOf),
      })),
      lineItems: (r.lineItems || []).map((l, i) => ({ lineNo: i + 1, name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount, group: l.group + 1 })),
      verification: r.evidence ? { verifiedAt: toDate(r.evidence.verifiedAt)?.toISOString(), warnings: r.evidence.warnings } : null,
    };
    return ok(`${data.store || '영수증'} ${won(r.totalAmount)} (${data.usedDate})`, data);
  }));

  // ---------- 정산 영수증 등록·수정·삭제 ----------

  server.registerTool('create_settlement_receipt', {
    title: '정산 영수증 등록',
    description: `멤버 개인 돈으로 산 영수증을 정산(1/n)에 올립니다. 사진 없이 말로 들은 금액으로는 부르지 마세요.
영수증의 품목 줄을 모두 line_items 에 넣으세요. 할인은 음수 금액 줄로 넣고 할인받은 품목과 같은 분담자를 지정합니다.
품목 금액 합계가 receipt_total 과 정확히 같아야 합니다.
분담자는 split_among(전체 기본값)으로 주고, 일부 품목만 다른 사람이 나누면 그 줄에 split_among 을 따로 넣습니다.
결과의 upload_url 을 사용자에게 꼭 보여주세요. 사용자가 그 링크에서 사진을 올려 서버 확인을 통과해야 등록됩니다.`,
    inputSchema: {
      space_id: spaceIdField,
      used_date: dateField('영수증에 찍힌 사용일'),
      store: z.string().min(1).describe('가게·사용처 이름 (영수증 상호)'),
      receipt_total: z.number().int().positive().describe('영수증 최종 결제금액 (원)'),
      paid_by: memberRef.optional().describe('실제로 돈 낸 사람. 생략하면 나'),
      split_among: z.array(memberRef).min(1).describe('기본 분담자 (모든 줄에 적용)'),
      line_items: z.array(z.object({
        name: z.string().min(1).describe('영수증에 찍힌 품목명'),
        quantity: z.number().int().positive().optional(),
        unit_price: z.number().int().optional(),
        amount: z.number().int().describe('이 줄 금액 (할인은 음수)'),
        split_among: z.array(memberRef).min(1).optional().describe('이 줄만 분담자가 다를 때'),
      })).min(1).max(200),
      memo: z.string().max(200).optional().describe('추가 메모'),
    },
    annotations: WRITE,
  }, handler(async (args, user) => {
    const space = await resolveSpace(user.id, args.space_id);
    const members = await getMembers(space.spaceId);
    const payer = args.paid_by ? resolveMemberRef(members, args.paid_by, '돈 낸 사람') : (members.find(m => m.userId === user.id) || { userId: user.id, displayName: user.displayName });
    const defaultSplit = resolveMemberRefs(members, args.split_among, '분담자');

    const lines = args.line_items.map(l => ({
      name: l.name.trim(),
      quantity: l.quantity ?? null,
      unitPrice: l.unit_price ?? null,
      amount: l.amount,
      splitAmong: l.split_among ? resolveMemberRefs(members, l.split_among, '분담자') : defaultSplit,
    }));
    const { items, lineItems } = validateReceiptLines({ lines, receiptTotal: args.receipt_total, usedDate: args.used_date });

    const payload = {
      usedDate: args.used_date,
      store: args.store.trim(),
      receiptTotal: args.receipt_total,
      paidBy: payer.userId,
      paidByName: payer.displayName,
      memo: (args.memo || '').trim(),
      items,
      lineItems,
    };
    const draftId = await createDraft({ kind: 'settlement', space, user, payload });
    const nameOf = (id) => members.find(m => m.userId === id)?.displayName || id;
    const url = uploadUrl(origin, draftId);
    return ok(`초안을 만들었습니다. 아직 등록되지 않았습니다. 사용자에게 이 링크를 보내 같은 영수증 사진을 올리게 하세요: ${url}`, {
      draftId,
      upload_url: url,
      status: '사진 업로드 대기 (24시간 유효)',
      space: space.name,
      usedDate: payload.usedDate,
      store: payload.store,
      total: payload.receiptTotal,
      paidBy: payload.paidByName,
      lines: lineItems.length,
      splitGroups: items.map(it => ({ itemName: it.itemName, amount: it.amount, perPerson: it.perPerson, splitAmong: it.splitAmong.map(nameOf) })),
    });
  }));

  server.registerTool('update_settlement_receipt', {
    title: '정산 영수증 수정',
    description: '내가 등록한 정산 영수증의 돈 낸 사람, 메모, 분담자를 바꿉니다. 금액·품목은 바꿀 수 없습니다(틀렸으면 삭제 후 다시 등록). 사진으로 확인된 영수증은 사용일도 바꿀 수 없습니다.',
    inputSchema: {
      space_id: spaceIdField,
      week_id: z.string().regex(/^\d{4}-W\d{2}$/),
      receipt_id: z.string(),
      paid_by: memberRef.optional(),
      memo: z.string().max(200).optional(),
      used_date: dateField('새 사용일 (사진 확인 안 된 옛 영수증만)').optional(),
      split_among: z.array(memberRef).min(1).optional().describe('모든 줄의 분담자를 이 사람들로'),
      line_splits: z.array(z.object({
        line_no: z.number().int().positive().describe('get_settlement_receipt 의 lineNo (옛 영수증은 group 번호)'),
        split_among: z.array(memberRef).min(1),
      })).optional().describe('특정 줄만 분담자 변경'),
    },
    annotations: { ...WRITE, idempotentHint: true },
  }, handler(async (args, user) => {
    const space = await resolveSpace(user.id, args.space_id);
    const [r, members] = await Promise.all([getReceipt(space.spaceId, args.week_id, args.receipt_id), getMembers(space.spaceId)]);
    if (r.submittedBy !== user.id) throw new ToolError('내가 등록한 영수증만 수정할 수 있습니다.');

    const changes = {};
    if (args.paid_by) {
      const payer = resolveMemberRef(members, args.paid_by, '돈 낸 사람');
      Object.assign(changes, { paidBy: payer.userId, paidByName: payer.displayName });
    }
    if (args.memo !== undefined) changes.memo = args.memo.trim();
    if (args.used_date) {
      if (r.evidence) throw new ToolError('사진으로 날짜가 확인된 영수증이라 사용일을 바꿀 수 없습니다.');
      if (!isValidDateString(args.used_date)) throw new ToolError('used_date 형식이 잘못됐습니다.');
      changes.belongsToDate = args.used_date;
    }

    if (args.split_among || args.line_splits) {
      const allSplit = args.split_among ? resolveMemberRefs(members, args.split_among, '분담자') : null;
      if (Array.isArray(r.lineItems)) {
        const lines = r.lineItems.map(l => ({ name: l.name, quantity: l.quantity, unitPrice: l.unitPrice, amount: l.amount, splitAmong: allSplit || r.items[l.group].splitAmong }));
        for (const ls of args.line_splits || []) {
          if (!lines[ls.line_no - 1]) throw new ToolError(`${ls.line_no}번 줄이 없습니다. (줄 수: ${lines.length})`);
          lines[ls.line_no - 1].splitAmong = resolveMemberRefs(members, ls.split_among, '분담자');
        }
        const grouped = groupLines(lines);
        if (grouped.items.some(it => it.amount <= 0)) throw new ToolError('할인 줄만 따로 묶여 금액이 0 이하가 됩니다. 할인 줄의 분담자를 할인받은 품목과 같게 해주세요.');
        Object.assign(changes, grouped);
      } else {
        const items = r.items.map(it => ({ ...it, splitAmong: allSplit || it.splitAmong }));
        for (const ls of args.line_splits || []) {
          if (!items[ls.line_no - 1]) throw new ToolError(`${ls.line_no}번 항목이 없습니다. (항목 수: ${items.length})`);
          items[ls.line_no - 1].splitAmong = resolveMemberRefs(members, ls.split_among, '분담자');
        }
        changes.items = items.map(it => ({ ...it, perPerson: Math.ceil(it.amount / it.splitAmong.length) }));
      }
    }

    if (Object.keys(changes).length === 0) throw new ToolError('바꿀 내용이 없습니다.');
    const result = await updateReceipt(space.spaceId, args.week_id, args.receipt_id, changes);
    return ok(result.moved ? `수정했고 ${formatWeekRange(result.weekId)} 정산으로 옮겼습니다.` : '수정했습니다.', result);
  }));

  server.registerTool('delete_settlement_receipt', {
    title: '정산 영수증 삭제',
    description: '내가 등록한 정산 영수증을 삭제합니다. 접수완료(마감)된 주차는 삭제할 수 없습니다. 되돌릴 수 없으니 사용자에게 먼저 확인하세요.',
    inputSchema: { space_id: spaceIdField, week_id: z.string().regex(/^\d{4}-W\d{2}$/), receipt_id: z.string() },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, handler(async ({ space_id, week_id, receipt_id }, user) => {
    const space = await resolveSpace(user.id, space_id);
    const r = await getReceipt(space.spaceId, week_id, receipt_id);
    if (r.submittedBy !== user.id) throw new ToolError('내가 등록한 영수증만 삭제할 수 있습니다.');
    await deleteReceipt(space.spaceId, week_id, receipt_id);
    return ok(`${r.store || r.memo || '영수증'} ${won(r.totalAmount)} 영수증을 삭제했습니다.`, { deleted: true, weekId: week_id, receiptId: receipt_id });
  }));

  // ---------- 공금 ----------

  server.registerTool('create_expense_request', {
    title: '공금 지출 청구',
    description: `스페이스 운영비(공금)로 산 것을 청구합니다. 매니저 승인 후 반영됩니다. 사진 없이 말로 들은 금액으로는 부르지 마세요.
영수증 품목을 모두 items 에 넣고(할인은 음수 단가), 단가×수량 합계가 receipt_total 과 정확히 같아야 합니다.
결과의 upload_url 을 사용자에게 꼭 보여주세요. 사진을 올려 확인을 통과해야 청구됩니다.`,
    inputSchema: {
      space_id: spaceIdField,
      used_date: dateField('영수증 사용일'),
      store: z.string().min(1).describe('구매처 (영수증 상호)'),
      receipt_total: z.number().int().positive().describe('영수증 최종 결제금액 (원)'),
      items: z.array(z.object({
        name: z.string().min(1),
        unit_price: z.number().int().describe('단가 (할인은 음수)'),
        quantity: z.number().int().positive(),
        spec: z.string().optional().describe('규격 (예: 2L, 30롤)'),
      })).min(1).max(200),
      memo: z.string().max(500).optional().describe('청구 사유'),
    },
    annotations: WRITE,
  }, handler(async (args, user) => {
    const space = await resolveSpace(user.id, args.space_id);
    requireFinance(space);
    const items = validateExpenseItems({ items: args.items, receiptTotal: args.receipt_total, usedDate: args.used_date });
    const payload = { usedDate: args.used_date, store: args.store.trim(), receiptTotal: args.receipt_total, items, memo: (args.memo || '').trim() };
    const draftId = await createDraft({ kind: 'expense', space, user, payload });
    const url = uploadUrl(origin, draftId);
    return ok(`청구 초안을 만들었습니다. 아직 청구되지 않았습니다. 사용자에게 이 링크를 보내 영수증 사진을 올리게 하세요: ${url}`, {
      draftId, upload_url: url, status: '사진 업로드 대기 (24시간 유효)', space: space.name, usedDate: payload.usedDate, store: payload.store, total: payload.receiptTotal, items: items.length,
    });
  }));

  server.registerTool('create_income_record', {
    title: '공금 입금 등록',
    description: '공금 계좌로 들어온 입금(회비·게스트비 등)을 등록합니다. 매니저 승인 후 반영됩니다. 입금·이체 내역 캡처가 필요합니다. upload_url 을 사용자에게 꼭 보여주세요.',
    inputSchema: {
      space_id: spaceIdField,
      used_date: dateField('입금일'),
      name: z.string().min(1).describe('항목명 (예: 회비, 게스트비)'),
      amount: z.number().int().positive().describe('입금액 (원)'),
      memo: z.string().max(500).optional(),
    },
    annotations: WRITE,
  }, handler(async (args, user) => {
    const space = await resolveSpace(user.id, args.space_id);
    requireFinance(space);
    if (!isValidDateString(args.used_date) || args.used_date > todayKst()) throw new ToolError('입금일이 잘못됐습니다.');
    const payload = { usedDate: args.used_date, itemName: args.name.trim(), amount: args.amount, memo: (args.memo || '').trim(), store: '' };
    const draftId = await createDraft({ kind: 'income', space, user, payload });
    const url = uploadUrl(origin, draftId);
    return ok(`입금 초안을 만들었습니다. 사용자에게 이 링크를 보내 입금 내역 캡처를 올리게 하세요: ${url}`, {
      draftId, upload_url: url, status: '사진 업로드 대기 (24시간 유효)', space: space.name, usedDate: payload.usedDate, name: payload.itemName, amount: payload.amount,
    });
  }));

  server.registerTool('get_finance', {
    title: '공금 현황',
    description: '공금 잔액(승인된 입금 − 승인된 지출)과 청구·입금 내역을 보여줍니다.',
    inputSchema: {
      space_id: spaceIdField,
      status: z.enum(['pending', 'approved', 'rejected', 'all']).optional().describe('기본: all'),
      limit: z.number().int().min(1).max(100).optional().describe('최근 몇 건 (기본 20)'),
    },
    annotations: READ,
  }, handler(async ({ space_id, status = 'all', limit = 20 }, user) => {
    const space = await resolveSpace(user.id, space_id);
    requireFinance(space);
    const expenses = await listExpenses(space.spaceId);
    const balance = summarizeBalance(expenses);
    const filtered = status === 'all' ? expenses : expenses.filter(e => e.status === status);
    const pendingCount = expenses.filter(e => e.status === 'pending').length;
    return ok(`${space.name} 공금 잔액 ${won(balance.balance)}, 승인 대기 ${pendingCount}건`, {
      space: space.name, ...balance, pendingCount, records: filtered.slice(0, limit).map(expenseSummary),
    });
  }));

  // ---------- 초안 ----------

  server.registerTool('get_draft', {
    title: '초안 상태',
    description: '등록 초안이 사진 확인을 통과해 등록됐는지, 거부됐다면 이유가 뭔지 보여줍니다.',
    inputSchema: { draft_id: z.string() },
    annotations: READ,
  }, handler(async ({ draft_id }, user) => {
    const d = await getOwnDraft(draft_id, user.id);
    const view = draftView(d, origin);
    return ok(`초안 상태: ${STATUS_TEXT[d.status] || d.status}`, view);
  }));

  server.registerTool('list_my_drafts', {
    title: '내 초안 목록',
    description: '최근 만든 등록 초안과 상태(사진 대기·등록 완료·만료 등)를 보여줍니다.',
    inputSchema: {},
    annotations: READ,
  }, handler(async (_args, user) => {
    const drafts = (await listOwnDrafts(user.id)).slice(0, 15);
    return ok(`최근 초안 ${drafts.length}건`, { drafts: drafts.map(d => ({ ...draftView(d, origin), statusText: STATUS_TEXT[d.status] || d.status })) });
  }));

  server.registerTool('cancel_draft', {
    title: '초안 취소',
    description: '아직 등록되지 않은 초안을 취소합니다.',
    inputSchema: { draft_id: z.string() },
    annotations: { ...WRITE, idempotentHint: true },
  }, handler(async ({ draft_id }, user) => {
    await cancelDraft(draft_id, user.id);
    return ok('초안을 취소했습니다.', { draftId: draft_id, status: 'canceled' });
  }));

  return server;
}
