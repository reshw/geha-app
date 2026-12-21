// 앱 영수증 접수 API — POST /api/receipt  { action, userId, spaceId, ... }
// 사용자 확인은 MCP 와 같은 수준이다 (userId 는 '누가 올렸나' 표시와 멤버 확인용). 남용은 하루 판독 횟수 제한으로 막는다.
import { sendJson, readBody } from '../mcp/http.js';
import { getUser, ToolError } from '../mcp/spaces.js';
import { scanReceipt, listDrafts, getDraft, saveWork, discardDraft, confirmReceipt } from './service.js';

const ACTIONS = {
  scan: (b) => scanReceipt({ userId: b.userId, spaceId: b.spaceId, imageUrl: b.imageUrl, payerId: b.payerId }),
  list: (b) => listDrafts({ userId: b.userId, spaceId: b.spaceId }),
  get: (b) => getDraft({ userId: b.userId, spaceId: b.spaceId, draftId: b.draftId }),
  save: (b) => saveWork({ userId: b.userId, spaceId: b.spaceId, draftId: b.draftId, work: b.work, payerId: b.payerId }),
  discard: (b) => discardDraft({ userId: b.userId, spaceId: b.spaceId, draftId: b.draftId }),
  confirm: (b, ctx) => confirmReceipt({
    userId: b.userId,
    spaceId: b.spaceId,
    draftId: b.draftId || null,
    usedDate: b.usedDate,
    store: b.store,
    memo: b.memo,
    paidBy: b.paidBy,
    receiptTotal: b.receiptTotal,
    lines: b.lines,
    allowDuplicate: !!b.allowDuplicate,
    origin: ctx.origin,
  }),
};

export async function receiptEndpoint(req, res, { origin }) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST 만 지원합니다.' }, { Allow: 'POST' });
  const body = readBody(req);
  if (body === null || typeof body !== 'object') return sendJson(res, 400, { error: '요청 형식이 올바르지 않습니다.' });

  const run = ACTIONS[body.action];
  if (!run) return sendJson(res, 400, { error: `알 수 없는 동작입니다: ${body.action}` });
  if (!body.userId || !body.spaceId) return sendJson(res, 400, { error: 'userId 와 spaceId 가 필요합니다.' });

  try {
    if (!(await getUser(String(body.userId)))) return sendJson(res, 401, { error: '로그인 정보를 확인할 수 없습니다.' });
    return sendJson(res, 200, await run(body, { origin }));
  } catch (e) {
    if (e instanceof ToolError) return sendJson(res, 400, { error: e.message });
    console.error(`영수증 접수 API 오류 (${body.action}):`, e);
    return sendJson(res, 500, { error: '서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
  }
}
