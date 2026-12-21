// 영수증·전표·주문내역 사진 판독 — Claude Haiku + 하네스
//   · 가이드라인(시스템 프롬프트): 줄 누락·할인줄·금액이 단가인 영수증·거래내역 목록 등 실제 영수증에서 틀린 유형
//   · 검증 재시도: 줄 합계 ≠ 합계면 차이를 알려주고 다시 읽게 한다 (최대 2회)
//   · 코드 보정: 금액=단가 해석, 거래내역 합계 유도
// 판독은 "사용자가 확인할 초안"일 뿐이다. 등록 여부는 사용자 확인과 서버 검증(confirm)이 정한다.
import Anthropic from '@anthropic-ai/sdk';
import { ToolError } from '../mcp/spaces.js';
import { todayKst } from '../mcp/kst.js';

const MAX_RETRY = 2;
const model = () => process.env.RECEIPT_SCAN_MODEL || 'claude-haiku-5-5';

export const RECEIPT_KINDS = ['card_slip', 'itemized_receipt', 'order_screen', 'transaction_list', 'transfer', 'other'];
// 구매 증빙으로 볼 수 있는 종류 (MCP 사진 대조에서 'receipt' 로 취급)
export const PURCHASE_KINDS = ['card_slip', 'itemized_receipt', 'order_screen', 'transaction_list'];

const nullableInt = (description) => ({ anyOf: [{ type: 'integer' }, { type: 'null' }], description });

export const READ_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'store', 'date', 'total', 'line_items'],
  properties: {
    kind: {
      type: 'string',
      enum: RECEIPT_KINDS,
      description: 'card_slip=카드 매출전표(품목 없이 합계만), itemized_receipt=품목이 찍힌 영수증, order_screen=배달앱·키오스크 주문 화면, transaction_list=카드앱·은행앱 거래내역 목록, transfer=계좌이체·입금 화면, other=그 외(대화 캡처 등)',
    },
    store: { type: 'string', description: '가맹점/상호명. 흐리면 읽히는 대로, 불확실하면 빈 문자열' },
    date: { type: 'string', description: '거래 날짜 YYYY-MM-DD. 안 보이면 빈 문자열' },
    total: nullableInt('최종 결제 금액(내실금액/신용액/승인금액). 안 보이면 null'),
    line_items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'quantity', 'unit_price', 'amount', 'highlighted'],
        properties: {
          name: { type: 'string' },
          quantity: nullableInt('수량. 없으면 null'),
          unit_price: nullableInt('단가. 없으면 null'),
          amount: { type: 'integer', description: '줄 금액. 할인·쿠폰·포인트사용은 음수' },
          highlighted: { type: 'boolean', description: '형광펜/마커로 칠해진 줄이면 true' },
        },
      },
    },
  },
};

const SYSTEM = `한국 영수증·카드전표·주문내역 판독기. 보이는 것만 적고 추측하지 않는다. 금액은 원 단위 정수.
가이드라인:
1. 품목은 인쇄된 순서대로 한 줄도 빼지 않는다. 같은 이름이 두 번 나오면 두 줄 그대로 적는다(합치지 않는다).
2. 수량이 2 이상이면 quantity와 unit_price를 적고, amount는 그 줄에 찍힌 금액(단가x수량)이다.
3. 할인·이벤트할인·쿠폰·포인트사용·총할인 등 깎이는 항목은 amount를 음수로 한 줄 추가한다. '총 구매액' 아래의 '이벤트 할인', '총 할인액'을 놓치기 쉽다.
4. 총 구매액, 합계, 내실금액, 부가세, 면세/과세 물품가액, 포인트 적립은 품목이 아니다. 줄에 넣지 않는다.
5. total은 최종 결제액(내실금액/신용액/카드 승인금액)이다. 품목 합계에서 할인을 뺀 값과 같아야 한다.
6. 카드 매출전표처럼 품목이 없으면 line_items는 빈 배열이다. 지어내지 않는다. 카톡 대화 등 영수증이 아니면 kind=other.
7. 날짜의 26/12/19 같은 표기는 연/월/일이다.
8. 형광펜·마커로 칠해진 줄은 highlighted=true, 아니면 false.
9. 화면이 잘려 합계가 안 보이면 total=null.
10. 금액 열이 '단가'인 영수증도 있다(수량 3, 금액 2,000 → 3잔 6,000). 그 경우 quantity=3, unit_price=2000, amount=6000으로 적는다. 수량x단가가 amount와 맞게 적는다.
11. 카드앱·은행앱의 거래내역/승인내역 목록은 kind=transaction_list로 하고, 거래 하나를 한 줄로 적는다(금액은 양수로). 합계가 화면에 없으면 total=null.`;

// Cloudinary 이미지는 긴 변 1600px JPG 로 줄여서 보낸다 (비용·속도)
export const shrinkImageUrl = (url) => (url.includes('/image/upload/') ? url.replace('/image/upload/', '/image/upload/f_jpg,w_1600,q_auto/') : url);

export const isCloudinaryImageUrl = (url) => /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]+\/image\/upload\/\S+$/.test(String(url || ''));

let client = null;
const getClient = () => (client ||= new Anthropic());

async function callModel(imageUrl, feedback) {
  if (globalThis.__LOUNGE_TEST_SCAN__) return globalThis.__LOUNGE_TEST_SCAN__(imageUrl, feedback);
  const text = feedback
    ? `오늘은 ${todayKst()}. 이 사진을 판독해줘.\n\n[이전 판독의 문제] ${feedback}\n사진을 다시 꼼꼼히 보고 빠진 줄·할인줄·잘못 읽은 금액을 바로잡아 다시 판독해줘.`
    : `오늘은 ${todayKst()}. 이 사진을 판독해줘.`;
  let res;
  try {
    res = await getClient().messages.create({
      model: model(),
      max_tokens: 8192,
      system: SYSTEM,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: READ_SCHEMA } },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: shrinkImageUrl(imageUrl) } }, { type: 'text', text }] }],
    });
  } catch (e) {
    console.error('영수증 판독 호출 실패:', e.status, e.message);
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new ToolError('사진 판독 서비스 설정에 문제가 있습니다. 관리자에게 알려주세요.');
    if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.APIConnectionError) throw new ToolError('사진 판독이 지금 바쁩니다. 잠시 후 다시 시도해주세요.');
    throw new ToolError('사진을 읽지 못했습니다. 직접 입력으로 이어서 등록할 수 있습니다.');
  }
  if (res.stop_reason !== 'end_turn') throw new ToolError('사진을 끝까지 읽지 못했습니다. 직접 입력으로 이어서 등록할 수 있습니다.');
  const block = res.content.find((b) => b.type === 'text');
  let parsed;
  try {
    parsed = JSON.parse(block?.text || '');
  } catch {
    throw new ToolError('사진 판독 결과를 해석하지 못했습니다. 직접 입력으로 이어서 등록할 수 있습니다.');
  }
  return { parsed, usage: { input: res.usage.input_tokens, output: res.usage.output_tokens } };
}

const toLine = (l) => ({
  name: String(l.name || '').trim() || '품목',
  quantity: Number.isInteger(l.quantity) ? l.quantity : null,
  unitPrice: Number.isInteger(l.unit_price) ? l.unit_price : null,
  amount: l.amount,
  highlighted: !!l.highlighted,
});
const sumOf = (lines) => lines.reduce((s, l) => s + l.amount, 0);

// 코드 보정 — 모델이 놓치기 쉬운 해석 두 가지
function autoFix(read) {
  const notes = [];
  if (read.lineItems.length && read.total != null && sumOf(read.lineItems) !== read.total) {
    const alt = read.lineItems.map((l) => (l.quantity > 1 && l.unitPrice == null ? { ...l, amount: l.amount * l.quantity } : l));
    if (sumOf(alt) === read.total) {
      read.lineItems = alt;
      notes.push('amount_is_unit_price');
    }
  }
  if (read.kind === 'transaction_list' && read.total == null && read.lineItems.length) {
    read.total = sumOf(read.lineItems);
    read.derivedTotal = true;
    notes.push('total_derived_from_lines');
  }
  return notes;
}

/**
 * 사진 한 장을 읽는다.
 * @returns { kind, store, date, total, derivedTotal, lineItems, lineSum, sumMatches, attempts, notes, usage }
 */
export async function readReceiptImage(imageUrl) {
  let feedback = null;
  let attempts = 0;
  const usage = { input: 0, output: 0 };
  let read;
  let notes = [];
  while (true) {
    const { parsed, usage: u } = await callModel(imageUrl, feedback);
    attempts += 1;
    usage.input += u.input;
    usage.output += u.output;
    read = {
      kind: RECEIPT_KINDS.includes(parsed.kind) ? parsed.kind : 'other',
      store: String(parsed.store || '').trim(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(parsed.date || '') ? parsed.date : '',
      total: Number.isInteger(parsed.total) ? parsed.total : null,
      derivedTotal: false,
      lineItems: (parsed.line_items || []).filter((l) => Number.isInteger(l.amount)).map(toLine),
    };
    notes = autoFix(read);
    const mismatch = read.lineItems.length > 0 && read.total != null && sumOf(read.lineItems) !== read.total;
    if (!mismatch || attempts > MAX_RETRY) break;
    feedback = `줄 금액 합계가 ${sumOf(read.lineItems)}원인데 최종 결제 금액은 ${read.total}원으로 ${sumOf(read.lineItems) - read.total}원 차이가 난다. 줄 ${read.lineItems.length}개를 읽었다.`;
  }
  const lineSum = sumOf(read.lineItems);
  return {
    ...read,
    lineSum,
    sumMatches: read.lineItems.length > 0 && read.total != null && lineSum === read.total,
    attempts,
    notes,
    usage,
    model: model(),
  };
}
