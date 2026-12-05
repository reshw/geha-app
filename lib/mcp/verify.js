// 증빙 사진 대조: 올린 사진을 서버가 직접 읽어 초안(AI가 채팅에서 읽은 내용)과 합계·날짜가 맞는지 확인한다.
// 맞지 않으면 등록하지 않는다. "사진 없이 말로만" 또는 "다른 사진"으로 등록되는 것을 막는 장치.
import OpenAI from 'openai';
import { sha256 } from './tokens.js';

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const EXTRACT_SCHEMA = {
  name: 'evidence',
  strict: true,
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'readable', 'store', 'date', 'total', 'line_items'],
    properties: {
      kind: { type: 'string', enum: ['receipt', 'transfer', 'other'], description: 'receipt=구매 영수증/카드전표, transfer=계좌이체·입금 내역 화면, other=그 외' },
      readable: { type: 'boolean', description: '합계 금액을 확실히 읽을 수 있으면 true' },
      store: { type: 'string', description: '가게/상호명 (이체면 보낸 사람·받는 사람). 없으면 빈 문자열' },
      date: { type: 'string', description: '거래 날짜 YYYY-MM-DD. 안 보이면 빈 문자열' },
      total: { type: ['integer', 'null'], description: '최종 결제(또는 이체) 금액, 원 단위 정수' },
      line_items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['name', 'amount'],
          properties: { name: { type: 'string' }, amount: { type: 'integer' } },
        },
      },
    },
  },
};

async function fetchImageHash(imageUrl) {
  const r = await fetch(imageUrl);
  if (!r.ok) throw new Error(`이미지를 불러오지 못했습니다 (${r.status})`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('이미지가 너무 큽니다.');
  return sha256(buf);
}

async function extract(imageUrl) {
  if (globalThis.__LOUNGE_TEST_EXTRACT__) return globalThis.__LOUNGE_TEST_EXTRACT__(imageUrl);
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const response = await openai.chat.completions.create({
    model: process.env.MCP_VERIFY_MODEL || 'gpt-4o-mini',
    temperature: 0,
    response_format: { type: 'json_schema', json_schema: EXTRACT_SCHEMA },
    messages: [
      { role: 'system', content: '한국 영수증·카드전표·계좌이체 화면을 판독한다. 보이는 값만 적고 추측하지 않는다. 금액은 원 단위 정수.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '이 사진의 종류, 상호, 거래 날짜, 최종 결제금액, 품목 줄(이름·금액)을 읽어줘. 할인 줄은 음수 금액.' },
          { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
        ],
      },
    ],
  });
  return JSON.parse(response.choices[0].message.content);
}

const won = (n) => `${Number(n).toLocaleString('ko-KR')}원`;
const normalizeName = (s) => String(s || '').replace(/[\s()㈜(주)]/g, '').toLowerCase();

/**
 * @param draft { kind: 'settlement'|'expense'|'income', usedDate, amount, store, lineAmounts: number[] }
 * @returns { ok, reasons: string[], warnings: string[], read, imageSha256 }
 */
export async function verifyEvidence(imageUrl, draft) {
  const imageSha256 = await fetchImageHash(imageUrl);
  const read = await extract(imageUrl);
  const reasons = [];
  const warnings = [];

  if (draft.kind === 'income') {
    if (read.kind === 'other') reasons.push('입금·이체 내역이나 영수증 사진이 아닙니다.');
  } else if (read.kind !== 'receipt') {
    reasons.push('영수증(카드전표) 사진이 아닙니다.');
  }

  if (!read.readable || read.total == null) {
    reasons.push('사진에서 합계 금액을 읽을 수 없습니다. 영수증 전체가 나오게 밝은 곳에서 다시 찍어주세요.');
  } else if (read.total !== draft.amount) {
    reasons.push(`사진의 합계는 ${won(read.total)}인데 등록하려는 금액은 ${won(draft.amount)}입니다.`);
  }

  if (read.date) {
    if (read.date !== draft.usedDate) reasons.push(`사진의 날짜는 ${read.date}인데 등록하려는 사용일은 ${draft.usedDate}입니다.`);
  } else {
    warnings.push('사진에서 날짜를 읽지 못했습니다.');
  }

  if (draft.store && read.store) {
    const a = normalizeName(draft.store);
    const b = normalizeName(read.store);
    if (a && b && !a.includes(b) && !b.includes(a)) warnings.push(`가게 이름이 다르게 읽혔습니다 (사진: ${read.store}, 입력: ${draft.store}).`);
  }

  if (draft.lineAmounts?.length && read.line_items?.length) {
    const remaining = [...draft.lineAmounts];
    let unmatched = 0;
    for (const item of read.line_items) {
      const i = remaining.indexOf(item.amount);
      if (i === -1) unmatched += 1;
      else remaining.splice(i, 1);
    }
    if (unmatched || remaining.length) warnings.push(`품목 줄 금액이 사진 판독과 ${Math.max(unmatched, remaining.length)}줄 다릅니다.`);
  }

  return { ok: reasons.length === 0, reasons, warnings, read, imageSha256 };
}
