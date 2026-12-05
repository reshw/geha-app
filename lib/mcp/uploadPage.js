// 증빙 사진 업로드 페이지 (/r/<초안ID>?t=<서명>)
// AI가 만든 초안 내용을 보여주고, 사진을 고르면 Cloudinary 에 올린 뒤 서버가 대조해 확정한다.
import { sendHtml, sendJson, escapeHtml, pageShell, readBody } from './http.js';
import { getDraft, checkUploadToken, submitEvidence, isOurCloudinaryUrl } from './drafts.js';
import { getMembers } from './spaces.js';

const won = (n) => `${Number(n || 0).toLocaleString('ko-KR')}원`;
const KIND_LABEL = { settlement: '정산 영수증', expense: '공금 지출 청구', income: '공금 입금' };

function resultHtml(result) {
  if (!result) return '';
  if (result.type === 'settlement') {
    return `<p>${escapeHtml(result.weekRange)} 정산에 들어갔습니다.${result.carriedOver ? ' (원래 주차가 마감돼 열려 있는 주차로 넘어감)' : ''}</p>`;
  }
  return '<p>매니저 승인을 기다립니다.</p>';
}

async function summaryHtml(draft) {
  const p = draft.payload;
  if (draft.kind === 'income') {
    return `<table><tr><th>입금일</th><td>${escapeHtml(p.usedDate)}</td></tr><tr><th>항목</th><td>${escapeHtml(p.itemName)}</td></tr><tr><th>금액</th><td class="n"><b>${won(p.amount)}</b></td></tr></table>`;
  }

  const head = `<table><tr><th>사용일</th><td>${escapeHtml(p.usedDate)}</td></tr><tr><th>사용처</th><td>${escapeHtml(p.store)}</td></tr>${p.paidByName ? `<tr><th>돈 낸 사람</th><td>${escapeHtml(p.paidByName)}</td></tr>` : ''}<tr><th>합계</th><td class="n"><b>${won(p.receiptTotal)}</b></td></tr></table>`;

  if (draft.kind === 'expense') {
    const rows = p.items.map(it => `<tr><td>${escapeHtml(it.itemName)}${it.itemSpec ? ` <span class="muted">${escapeHtml(it.itemSpec)}</span>` : ''}</td><td class="n">${it.itemQty}</td><td class="n">${won(it.total)}</td></tr>`).join('');
    return `${head}<h2 style="margin-top:14px">품목 ${p.items.length}개</h2><table><tr><th>품목</th><th class="n">수량</th><th class="n">금액</th></tr>${rows}</table>`;
  }

  const members = await getMembers(draft.spaceId).catch(() => []);
  const nameOf = (id) => members.find(m => m.userId === id)?.displayName || id;
  const groups = p.items.map((it, i) => `<tr><td>${i + 1}. ${escapeHtml(it.itemName)}<br><span class="muted">${it.splitAmong.map(nameOf).map(escapeHtml).join(', ')}</span></td><td class="n">${won(it.amount)}<br><span class="muted">1인 ${won(it.perPerson)}</span></td></tr>`).join('');
  const lines = p.lineItems.map(l => `<tr><td>${escapeHtml(l.name)}</td><td class="n">${l.quantity ?? ''}</td><td class="n">${won(l.amount)}</td><td class="n">${l.group + 1}</td></tr>`).join('');
  return `${head}
<h2 style="margin-top:14px">나누는 방법</h2><table>${groups}</table>
<details style="margin-top:10px"><summary>영수증 품목 ${p.lineItems.length}줄 보기</summary>
<table><tr><th>품목</th><th class="n">수량</th><th class="n">금액</th><th class="n">묶음</th></tr>${lines}</table></details>`;
}

// GET /r/:id
export async function uploadPage(req, res, { draftId, query }) {
  if (!checkUploadToken(draftId, query.t)) return sendHtml(res, 404, pageShell('링크 오류', '<div class="card"><h1>잘못된 링크입니다</h1></div>'));
  const draft = await getDraft(draftId);
  if (!draft) return sendHtml(res, 404, pageShell('링크 오류', '<div class="card"><h1>초안을 찾을 수 없습니다</h1></div>'));

  const title = `${KIND_LABEL[draft.kind]} — ${draft.spaceName}`;
  const summary = await summaryHtml(draft);

  if (draft.status === 'done') {
    return sendHtml(res, 200, pageShell(title, `<h1 class="ok">등록 완료</h1><div class="card">${resultHtml(draft.result)}${summary}</div>`));
  }
  if (draft.status === 'canceled' || draft.status === 'expired') {
    return sendHtml(res, 200, pageShell(title, `<h1>${draft.status === 'canceled' ? '취소된 초안입니다' : '만료된 초안입니다 (24시간 경과)'}</h1><div class="card"><p>AI에게 다시 등록해달라고 해주세요.</p></div>`));
  }

  const last = draft.lastCheck && !draft.lastCheck.ok
    ? `<div class="card"><h2 class="bad">지난번 사진은 확인에 실패했습니다</h2><ul>${draft.lastCheck.reasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul><p class="muted">내용이 틀렸다면 AI에게 고쳐서 다시 만들어달라고 하세요.</p></div>`
    : '';
  const what = draft.kind === 'income' ? '입금·이체 내역 캡처' : '영수증 사진';

  sendHtml(res, 200, pageShell(title, `
<h1>${escapeHtml(KIND_LABEL[draft.kind])} 확인</h1>
<p class="muted">${escapeHtml(draft.userName)} · ${escapeHtml(draft.spaceName)} · 아래 내용이 맞으면 ${what}을 올려주세요. 사진과 합계·날짜가 맞아야 등록됩니다.</p>
<div class="card">${summary}</div>
${last}
<div class="card" id="box">
  <label class="btn" for="f">${what} 올리기</label>
  <input id="f" type="file" accept="image/*" hidden>
  <p id="msg" class="muted" style="margin:10px 0 0"></p>
  <img id="pv" class="preview" hidden alt="">
</div>
<script>
(() => {
  const CLOUD = ${JSON.stringify(process.env.VITE_CLOUDINARY_CLOUD_NAME || process.env.CLOUDINARY_CLOUD_NAME || '')};
  const PRESET = ${JSON.stringify(process.env.VITE_CLOUDINARY_UPLOAD_PRESET || process.env.CLOUDINARY_UPLOAD_PRESET || '')};
  const EVIDENCE_URL = ${JSON.stringify(`/r/${draftId}/evidence`)};
  const T = ${JSON.stringify(query.t)};
  const f = document.getElementById('f'), msg = document.getElementById('msg'), pv = document.getElementById('pv'), label = document.querySelector('label[for=f]');
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const say = (html, cls) => { msg.className = cls || 'muted'; msg.innerHTML = html; };

  // 큰 사진·HEIC 를 2000px JPEG 로 줄인다 (업로드 시간 단축, 판독 형식 통일)
  async function toJpeg(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = url; });
      const scale = Math.min(1, 2000 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.88));
    } catch { return file; } finally { URL.revokeObjectURL(url); }
  }

  f.addEventListener('change', async () => {
    const file = f.files[0]; if (!file) return;
    label.setAttribute('aria-disabled', 'true'); label.style.opacity = .5; label.style.pointerEvents = 'none';
    pv.src = URL.createObjectURL(file); pv.hidden = false;
    try {
      say('사진 올리는 중…');
      const fd = new FormData(); fd.append('file', await toJpeg(file)); fd.append('upload_preset', PRESET);
      const up = await fetch('https://api.cloudinary.com/v1_1/' + CLOUD + '/image/upload', { method: 'POST', body: fd });
      const upJson = await up.json(); if (!up.ok) throw new Error((upJson.error && upJson.error.message) || '업로드 실패');
      say('사진과 내용을 맞춰보는 중… (10초 정도)');
      const r = await fetch(EVIDENCE_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ t: T, imageUrl: upJson.secure_url }) });
      const j = await r.json();
      const warn = (j.warnings || []).length ? '<p class="warn">참고: ' + j.warnings.map(esc).join(' / ') + '</p>' : '';
      if (j.status === 'done') {
        document.getElementById('box').innerHTML = '<h2 class="ok">등록됐습니다</h2><p>' + esc(j.detail || '') + '</p>' + warn + '<p class="muted">AI 채팅으로 돌아가셔도 됩니다.</p>';
        return;
      }
      if (j.status === 'closed') { say(esc(j.message), ''); return; }
      say('<b class="bad">' + esc(j.message) + '</b><ul>' + (j.reasons || []).map(x => '<li>' + esc(x) + '</li>').join('') + '</ul>' + warn + '내용이 틀렸다면 AI에게 고쳐달라고 하고, 사진이 흐리면 다시 찍어 올려주세요.', '');
    } catch (e) {
      say('<b class="bad">실패: ' + esc(e.message) + '</b> 다시 시도해주세요.', '');
    } finally {
      f.value = ''; label.removeAttribute('aria-disabled'); label.style.opacity = ''; label.style.pointerEvents = '';
    }
  });
})();
</script>`));
}

// POST /r/:id/evidence
export async function evidenceEndpoint(req, res, { draftId, origin }) {
  if (req.method !== 'POST') return sendJson(res, 405, { status: 'error', message: 'POST only' });
  const body = readBody(req) || {};
  if (!checkUploadToken(draftId, body.t)) return sendJson(res, 403, { status: 'closed', message: '잘못된 링크입니다.' });
  if (!isOurCloudinaryUrl(body.imageUrl)) return sendJson(res, 400, { status: 'rejected', message: '이 페이지에서 올린 사진만 받습니다.', reasons: [] });

  const out = await submitEvidence(draftId, body.imageUrl, { origin });
  if (out.status === 'done' && out.result) {
    out.detail = out.result.type === 'settlement'
      ? `${out.result.weekRange} 정산에 들어갔습니다.${out.result.carriedOver ? ' (원래 주차가 마감돼 열려 있는 주차로 넘어감)' : ''}`
      : '매니저 승인을 기다립니다.';
  }
  sendJson(res, 200, out);
}
