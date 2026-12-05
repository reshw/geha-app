// HS256 JWT 와 해시 유틸 (외부 의존성 없이 node:crypto)
import crypto from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function secret() {
  const s = process.env.MCP_AUTH_SECRET;
  if (!s || s.length < 32) throw new Error('MCP_AUTH_SECRET 환경변수(32자 이상)가 필요합니다.');
  return s;
}

export function signJwt(payload, ttlSeconds) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iat: now, exp: now + ttlSeconds, ...payload };
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const data = `${head}.${b64url(JSON.stringify(body))}`;
  const sig = crypto.createHmac('sha256', secret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

// 서명·만료·용도(typ) 확인. 실패하면 null.
export function verifyJwt(token, expectedTyp) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', secret()).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  if (expectedTyp && payload.typ !== expectedTyp) return null;
  return payload;
}

export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const sha256b64url = (value) => crypto.createHash('sha256').update(value).digest('base64url');

// 링크용 짧은 서명 (사진 업로드 링크)
export const hmac = (value) => crypto.createHmac('sha256', secret()).update(value).digest('base64url').slice(0, 32);
export const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
