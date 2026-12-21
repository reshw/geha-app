// 영수증 접수 화면의 순수 계산 로직 (화면과 분리해서 테스트할 수 있게)
// 서버(lib/receipt/service.js validateScanLines · lib/mcp/settlement.js groupLines)와 같은 규칙이어야 한다.

export const todayKst = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });

let seq = 0;
export const newLineId = () => `l${Date.now().toString(36)}${seq++}`;

// "12,000" "-1000" "12000원" → 정수. 비었거나 숫자가 아니면 NaN
export const parseAmount = (s) => {
  const t = String(s ?? '').replace(/[,\s원]/g, '');
  if (!/^-?\d+$/.test(t)) return NaN;
  return Number(t);
};

export const formatWon = (n) => `${Number(n).toLocaleString('ko-KR')}원`;

// count: 이 품목을 나눠 낼 인원수(1단계), splitAmong: 실제 고른 사람(2단계)
export const blankLine = (count = 2, splitAmong = []) => ({
  id: newLineId(), name: '', amount: '', quantity: null, unitPrice: null, highlighted: false, origin: 'manual', count: count ? String(count) : '', splitAmong: [...splitAmong], excluded: false,
});

// 예전 임시저장(인원수 칸이 없던 때)을 새 모양으로
export const normalizeLine = (l, defaultCount = 2) => ({ ...l, count: l.count != null && l.count !== '' ? String(l.count) : String(l.splitAmong?.length || defaultCount), splitAmong: l.splitAmong || [] });

export const parseCount = (s) => { const t = String(s ?? '').trim(); return /^\d+$/.test(t) ? Number(t) : NaN; };

/** 사진 판독 결과 → 줄 목록. 줄이 없는 전표는 합계 한 줄, 아무것도 없으면 빈 배열. */
export function linesFromScan(scan, defaultCount = 2) {
  if (scan?.lineItems?.length) {
    return scan.lineItems.map((l) => ({
      id: newLineId(), name: l.name, amount: String(l.amount), quantity: l.quantity ?? null, unitPrice: l.unitPrice ?? null,
      highlighted: !!l.highlighted, origin: 'scan', count: String(defaultCount), splitAmong: [], excluded: false,
    }));
  }
  if (scan?.total != null) {
    return [{ ...blankLine(defaultCount), name: scan.store || '결제', amount: String(scan.total), origin: 'scan' }];
  }
  return [];
}

export function sumLines(lines) {
  return lines.reduce((s, l) => { const n = parseAmount(l.amount); return s + (Number.isNaN(n) ? 0 : n); }, 0);
}

/** 1단계 검사: 줄이 채워졌고 합계가 영수증 합계와 같은가 */
export function checkItems(lines, receiptTotal) {
  if (!Number.isInteger(receiptTotal) || receiptTotal <= 0) return { ok: false, reason: '영수증 합계를 입력해주세요.', remaining: null, sum: sumLines(lines) };
  const sum = sumLines(lines);
  const remaining = receiptTotal - sum;
  if (!lines.length) return { ok: false, reason: '품목을 한 줄 이상 넣어주세요.', remaining, sum };
  const bad = lines.findIndex((l) => !l.name.trim() || !Number.isInteger(parseAmount(l.amount)) || parseAmount(l.amount) === 0);
  if (bad !== -1) return { ok: false, reason: `${bad + 1}번째 줄의 이름과 금액(0이 아닌 숫자)을 확인해주세요.`, remaining, sum };
  if (remaining !== 0) return { ok: false, reason: remaining > 0 ? `${formatWon(remaining)}이 모자랍니다.` : `${formatWon(-remaining)}이 넘칩니다.`, remaining, sum };
  const noCount = lines.findIndex((l) => !l.excluded && !(parseCount(l.count) >= 1));
  if (noCount !== -1) return { ok: false, reason: `"${lines[noCount].name}" 품목의 인원수를 넣어주세요. (정산에서 뺄 품목은 '정산 제외')`, remaining: 0, sum };
  return { ok: true, reason: '', remaining: 0, sum };
}

/** 2단계 검사: 정산에 넣는 품목마다 1단계에서 정한 인원수만큼 골랐는가 */
export function checkPeople(lines) {
  const included = lines.filter((l) => !l.excluded);
  if (!included.length) return { ok: false, reason: '정산할 줄이 없습니다. 모든 줄이 정산 제외입니다.' };
  const bad = lines.findIndex((l) => !l.excluded && l.splitAmong.length !== parseCount(l.count));
  if (bad !== -1) { const b = lines[bad]; return { ok: false, reason: `"${b.name}" 품목: ${parseCount(b.count)}명 중 ${b.splitAmong.length}명 골랐어요.`, badId: b.id }; }
  return { ok: true, reason: '' };
}

const keyOf = (ids) => [...ids].sort().join(',');

/** 사람별 부담액 — 서버 groupLines 와 같게: 분담자가 같은 줄끼리 묶어 합계를 1/n 올림 */
export function calcShares(lines) {
  const groups = new Map();
  lines.filter((l) => !l.excluded).forEach((l) => {
    const amount = parseAmount(l.amount);
    if (Number.isNaN(amount)) return;
    const key = keyOf(l.splitAmong);
    if (!groups.has(key)) groups.set(key, { split: l.splitAmong, amount: 0, names: [] });
    const g = groups.get(key);
    g.amount += amount;
    if (amount > 0) g.names.push(l.name);
  });
  const perPerson = {};
  const items = [...groups.values()].map((g) => {
    const per = g.split.length ? Math.ceil(g.amount / g.split.length) : 0;
    g.split.forEach((id) => { perPerson[id] = (perPerson[id] || 0) + per; });
    return { ...g, per };
  });
  const includedTotal = items.reduce((s, it) => s + it.amount, 0);
  return { perPerson, items, includedTotal, roundedTotal: Object.values(perPerson).reduce((s, v) => s + v, 0) };
}

/** 줄 목록을 서버 confirm 형식으로 */
export function linesForServer(lines) {
  return lines.map((l) => ({
    name: l.name.trim(), quantity: l.quantity, unitPrice: l.unitPrice, amount: parseAmount(l.amount),
    splitAmong: l.excluded ? [] : l.splitAmong, excluded: l.excluded, origin: l.origin,
  }));
}

/** 증빙 수준 미리보기 (서버 evidenceLevel 과 같은 규칙) */
export function previewEvidence({ hasDraft, scan, receiptTotal }) {
  if (!hasDraft) return 'none';
  if (scan && scan.total != null && !scan.derivedTotal && scan.total === receiptTotal) return 'verified';
  return 'unverified';
}

export const EVIDENCE_LABEL = {
  verified: { text: '사진 합계와 일치', tone: 'green' },
  unverified: { text: '사진 첨부 · 합계 미대조', tone: 'amber' },
  none: { text: '증빙 없음 (직접 입력)', tone: 'gray' },
};
