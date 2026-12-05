// 개인 연결 키: 카카오로 한 번 로그인하면 "내 전용 MCP 주소"(https://…/mcp/<키>)를 준다.
// AI 앱(Claude·ChatGPT 등)의 커스텀 커넥터에 이 주소만 붙여 넣으면 된다. 키는 해시로만 저장.
import { getDb, Timestamp, toDate } from './db.js';
import { signJwt, verifyJwt, randomToken, sha256 } from './tokens.js';
import { sendHtml, redirect, escapeHtml, pageShell } from './http.js';

const KEY_PREFIX = 'lk_';
const kakaoClientId = () => process.env.KAKAO_REST_API_KEY || process.env.VITE_KAKAO_REST_API_KEY;
const callbackUrl = (origin) => `${origin}/mcp-key/callback`;
export const connectorUrl = (origin, key) => `${origin}/mcp/${key}`;

export const looksLikeKey = (s) => typeof s === 'string' && /^lk_[A-Za-z0-9_-]{30,60}$/.test(s);

// 키 → userId (없거나 지워졌으면 null)
export async function userIdForKey(key) {
  if (!looksLikeKey(key)) return null;
  const ref = getDb().doc(`mcpKeys/${sha256(key)}`);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const d = snap.data();
  // 마지막 사용 시각은 하루 한 번만 갱신
  const last = toDate(d.lastUsedAt);
  if (!last || Date.now() - last.getTime() > 24 * 60 * 60 * 1000) {
    ref.update({ lastUsedAt: Timestamp.now() }).catch(() => {});
  }
  return String(d.userId);
}

// 새 키 발급. 사람당 하나 — 이전 키는 끊긴다.
export async function issueKey(userId) {
  const db = getDb();
  const userRef = db.doc(`users/${userId}`);
  const user = (await userRef.get()).data() || {};
  if (user.mcpKeyHash) await db.doc(`mcpKeys/${user.mcpKeyHash}`).delete();

  const key = KEY_PREFIX + randomToken(30);
  const hash = sha256(key);
  await db.doc(`mcpKeys/${hash}`).set({ userId, createdAt: Timestamp.now(), lastUsedAt: null });
  await userRef.set({ mcpKeyHash: hash, mcpKeyCreatedAt: Timestamp.now() }, { merge: true });
  return key;
}

export async function revokeKey(userId) {
  const db = getDb();
  const userRef = db.doc(`users/${userId}`);
  const user = (await userRef.get()).data() || {};
  if (user.mcpKeyHash) await db.doc(`mcpKeys/${user.mcpKeyHash}`).delete();
  await userRef.set({ mcpKeyHash: null, mcpKeyCreatedAt: null }, { merge: true });
}

// ---------- 페이지 ----------

const fmt = (d) => (d ? d.toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', dateStyle: 'medium', timeStyle: 'short' }) : '');

// GET /mcp-key : 설명 + 카카오 로그인 버튼
export function keyPage(req, res, { origin }) {
  const state = signJwt({ typ: 'mcp_key_login', action: 'show' }, 10 * 60);
  const kakao = new URL('https://kauth.kakao.com/oauth/authorize');
  kakao.searchParams.set('response_type', 'code');
  kakao.searchParams.set('client_id', kakaoClientId());
  kakao.searchParams.set('redirect_uri', callbackUrl(origin));
  kakao.searchParams.set('state', state);

  sendHtml(res, 200, pageShell('AI 연결 주소', `
<h1>AI 앱으로 영수증 올리기</h1>
<div class="card">
  <p>Claude·ChatGPT 같은 AI 앱에 <b>내 전용 연결 주소</b>를 한 번 넣어두면, 채팅에 영수증 사진을 올리고 "정산 올려줘"라고 말하는 것으로 등록할 수 있습니다.</p>
  <p class="muted">주소에는 내 개인 키가 들어 있습니다. 다른 사람에게 보내지 마세요.</p>
</div>
<a class="btn" href="${escapeHtml(kakao.toString())}">카카오로 로그인하고 주소 받기</a>`));
}

// GET /mcp-key/callback : 카카오 로그인 확인 → 키 발급(또는 재발급·해제)
export async function keyCallback(req, res, { origin, query }) {
  const fail = (status, msg) => sendHtml(res, status, pageShell('AI 연결 주소', `<div class="card"><h1>주소를 만들 수 없습니다</h1><p>${escapeHtml(msg)}</p></div><a class="btn" href="/mcp-key">처음으로</a>`));

  const state = verifyJwt(query.state, 'mcp_key_login');
  if (!state) return fail(400, '로그인 요청이 만료됐습니다. 다시 시도해주세요.');
  if (query.error) return fail(400, '카카오 로그인이 취소됐습니다.');

  let userId;
  try {
    const tokenRes = await fetch('https://kauth.kakao.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: kakaoClientId(),
        redirect_uri: callbackUrl(origin),
        code: String(query.code || ''),
        ...(process.env.KAKAO_CLIENT_SECRET ? { client_secret: process.env.KAKAO_CLIENT_SECRET } : {}),
      }),
    });
    const tokenJson = await tokenRes.json();
    if (!tokenRes.ok || !tokenJson.access_token) throw new Error(`token ${tokenRes.status} ${tokenJson.error_code || tokenJson.error || ''}`);
    const meRes = await fetch('https://kapi.kakao.com/v2/user/me', { headers: { Authorization: `Bearer ${tokenJson.access_token}` } });
    const me = await meRes.json();
    if (!meRes.ok || !me.id) throw new Error(`me ${meRes.status}`);
    userId = String(me.id);
  } catch (e) {
    console.error('카카오 로그인 실패:', e.message);
    return fail(502, '카카오 로그인 확인에 실패했습니다. 잠시 후 다시 시도해주세요.');
  }

  const userSnap = await getDb().doc(`users/${userId}`).get();
  if (!userSnap.exists) return fail(403, '라운지 앱에 가입된 카카오 계정이 아닙니다. 앱에서 먼저 가입해주세요.');
  const user = userSnap.data();
  const name = user.displayName || user.realName || '회원';

  // 같은 로그인으로 재발급·해제를 고를 수 있게 짧은 확인 토큰을 건다
  const manageToken = signJwt({ typ: 'mcp_key_manage', sub: userId }, 10 * 60);

  if (state.action === 'show' && user.mcpKeyHash) {
    return sendHtml(res, 200, pageShell('AI 연결 주소', `
<h1>${escapeHtml(name)}님은 이미 연결 주소가 있습니다</h1>
<div class="card">
  <p>${escapeHtml(fmt(toDate(user.mcpKeyCreatedAt)))}에 발급했습니다. 보안을 위해 주소는 발급할 때 한 번만 보여드립니다.</p>
  <p class="muted">주소를 잃어버렸다면 새로 발급하세요. 이전 주소로 연결한 AI 앱은 끊기니 새 주소로 다시 넣어야 합니다.</p>
</div>
<form method="post" action="/mcp-key/manage" style="margin-bottom:10px">
  <input type="hidden" name="t" value="${escapeHtml(manageToken)}"><input type="hidden" name="action" value="reissue">
  <button class="btn" type="submit">새 주소 발급</button>
</form>
<form method="post" action="/mcp-key/manage">
  <input type="hidden" name="t" value="${escapeHtml(manageToken)}"><input type="hidden" name="action" value="revoke">
  <button class="btn" type="submit" style="background:transparent;color:var(--bad);border:1px solid var(--line)">연결 끊기 (주소 삭제)</button>
</form>`));
  }

  const key = await issueKey(userId);
  return showKey(res, origin, name, key);
}

// POST /mcp-key/manage : 재발급·해제
export async function keyManage(req, res, { origin, body }) {
  const t = verifyJwt(body?.t, 'mcp_key_manage');
  if (!t) return redirect(res, '/mcp-key');
  const user = (await getDb().doc(`users/${t.sub}`).get()).data() || {};
  const name = user.displayName || user.realName || '회원';
  if (body.action === 'revoke') {
    await revokeKey(t.sub);
    return sendHtml(res, 200, pageShell('AI 연결 주소', `<div class="card"><h1>연결을 끊었습니다</h1><p>이전 주소로는 더 이상 접속할 수 없습니다.</p></div><a class="btn" href="/mcp-key">새 주소 받기</a>`));
  }
  const key = await issueKey(t.sub);
  return showKey(res, origin, name, key);
}

function showKey(res, origin, name, key) {
  const url = connectorUrl(origin, key);
  sendHtml(res, 200, pageShell('AI 연결 주소', `
<h1>${escapeHtml(name)}님의 연결 주소</h1>
<div class="card">
  <p class="muted">이 화면을 닫으면 다시 볼 수 없습니다. 지금 복사해서 AI 앱에 넣어주세요.</p>
  <textarea id="u" readonly rows="3" style="width:100%;font:13px ui-monospace,monospace;padding:10px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--text)">${escapeHtml(url)}</textarea>
  <button class="btn" type="button" style="margin-top:8px" onclick="navigator.clipboard.writeText(document.getElementById('u').value).then(()=>{this.textContent='복사했습니다'})">주소 복사</button>
</div>
<div class="card">
  <h2>Claude</h2>
  <p class="muted">claude.ai(웹) → 설정 → 커넥터 → 커스텀 커넥터 추가 → 이름 "라운지", URL 에 위 주소 → 추가. 휴대폰 앱에서도 바로 쓸 수 있습니다.</p>
  <h2>ChatGPT</h2>
  <p class="muted">chatgpt.com(웹) → 설정 → 앱(커넥터) → 개발자 모드 켜기 → 만들기 → URL 에 위 주소, 인증 "없음" → 만들기. 유료 플랜이 필요합니다.</p>
  <h2>그다음</h2>
  <p class="muted">채팅에 영수증 사진을 올리고 "철수랑 영희랑 나눠서 정산 올려줘"처럼 말하면 됩니다. AI가 준 링크에서 사진을 한 번 더 올리면 등록이 끝납니다.</p>
</div>`));
}
