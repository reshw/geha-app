// 라운지 정산·공금 MCP 서버 (Streamable HTTP, 상태 없음) + 연결 주소 발급 + 증빙 사진 업로드
//
// 경로 (vercel.json rewrites 가 ?__p=<원래 경로> 로 넘겨준다 — 함수 1개로 Hobby 함수 수 제한 대비)
//   POST /mcp/<개인키>          MCP (JSON-RPC). Authorization: Bearer <개인키> 도 허용
//   GET  /mcp-key               카카오 로그인 → 내 연결 주소 발급
//   GET  /mcp-key/callback      카카오 로그인 콜백
//   POST /mcp-key/manage        재발급·연결 끊기
//   GET  /r/<초안>?t=…          증빙 사진 업로드 페이지
//   POST /r/<초안>/evidence     사진 대조 후 확정
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from '../lib/mcp/tools.js';
import { userIdForKey, keyPage, keyCallback, keyManage } from '../lib/mcp/keys.js';
import { uploadPage, evidenceEndpoint } from '../lib/mcp/uploadPage.js';
import { sendJson, readBody, publicOrigin, CORS_HEADERS } from '../lib/mcp/http.js';

async function mcpEndpoint(req, res, { origin, key }) {
  if (req.method === 'GET' || req.method === 'DELETE') {
    // 상태 없는 서버: 서버→클라이언트 SSE 스트림과 세션 종료를 지원하지 않는다 (스펙상 405)
    return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { Allow: 'POST' });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });

  const auth = String(req.headers.authorization || '');
  const personalKey = key || (auth.startsWith('Bearer ') ? auth.slice(7).trim() : null);
  const userId = await userIdForKey(personalKey);
  if (!userId) {
    return sendJson(res, 401, {
      jsonrpc: '2.0',
      error: { code: -32001, message: `연결 주소의 개인 키가 없거나 해제됐습니다. ${origin}/mcp-key 에서 주소를 다시 받아 커넥터에 넣어주세요.` },
      id: null,
    });
  }

  const body = readBody(req);
  if (body === null) return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });

  req.auth = { token: personalKey, clientId: 'personal-key', scopes: [], extra: { userId } };
  for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);

  const server = createMcpServer({ origin });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    transport.close();
    server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const path = (url.searchParams.get('__p') || url.pathname).replace(/\/+$/, '') || '/';
  url.searchParams.delete('__p');
  const query = Object.fromEntries(url.searchParams);
  const origin = publicOrigin(req);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    return res.end();
  }

  try {
    let m;
    if ((m = /^\/mcp(?:\/([^/]+))?$/.exec(path))) return await mcpEndpoint(req, res, { origin, key: m[1] ? decodeURIComponent(m[1]) : null });
    if (path === '/mcp-key' && req.method === 'GET') return keyPage(req, res, { origin });
    if (path === '/mcp-key/callback' && req.method === 'GET') return await keyCallback(req, res, { origin, query });
    if (path === '/mcp-key/manage' && req.method === 'POST') return await keyManage(req, res, { origin, body: readBody(req) });
    if ((m = /^\/r\/([A-Za-z0-9_-]{6,40})$/.exec(path)) && req.method === 'GET') return await uploadPage(req, res, { origin, query, draftId: m[1] });
    if ((m = /^\/r\/([A-Za-z0-9_-]{6,40})\/evidence$/.exec(path))) return await evidenceEndpoint(req, res, { origin, draftId: m[1] });
    return sendJson(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('api/mcp 오류:', e);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error', message: '서버 오류가 발생했습니다.' });
  }
}
