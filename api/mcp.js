// 라운지 정산·공금 MCP 서버 (Streamable HTTP, 상태 없음) + 증빙 사진 업로드
//
// 경로 (vercel.json rewrites 가 ?__p=<원래 경로> 로 넘겨준다 — 함수 1개로 Hobby 함수 수 제한 대비)
//   POST /mcp/<내 사용자ID>     MCP (JSON-RPC). ID 는 '누가 올렸나' 표시용일 뿐 인증이 아니다.
//                               등록은 서버가 사진을 대조해 확정할 때만 일어난다.
//   GET  /r/<초안>              증빙 사진 업로드 페이지
//   POST /r/<초안>/evidence     사진 대조 후 확정
//   POST /api/receipt           앱 영수증 접수 (사진 판독·접수 대기·확정) — lib/receipt
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer } from '../lib/mcp/tools.js';
import { getUser } from '../lib/mcp/spaces.js';
import { uploadPage, evidenceEndpoint } from '../lib/mcp/uploadPage.js';
import { receiptEndpoint } from '../lib/receipt/endpoint.js';
import { sendJson, readBody, publicOrigin, CORS_HEADERS } from '../lib/mcp/http.js';

async function mcpEndpoint(req, res, { origin, userId }) {
  if (req.method === 'GET' || req.method === 'DELETE') {
    // 상태 없는 서버: 서버→클라이언트 SSE 스트림과 세션 종료를 지원하지 않는다 (스펙상 405)
    return sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { Allow: 'POST' });
  }
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });

  if (!userId || !(await getUser(userId))) {
    return sendJson(res, 404, {
      jsonrpc: '2.0',
      error: { code: -32001, message: '연결 주소가 틀렸습니다. 라운지 앱 더보기 화면의 "AI 연결 주소"를 그대로 넣어주세요.' },
      id: null,
    });
  }

  const body = readBody(req);
  if (body === null) return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });

  req.auth = { token: userId, clientId: 'user-url', scopes: [], extra: { userId } };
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
  const origin = publicOrigin(req);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    for (const [k, v] of Object.entries(CORS_HEADERS)) res.setHeader(k, v);
    return res.end();
  }

  try {
    let m;
    if ((m = /^\/mcp(?:\/([^/]+))?$/.exec(path))) return await mcpEndpoint(req, res, { origin, userId: m[1] ? decodeURIComponent(m[1]) : null });
    if (path === '/receipt') return await receiptEndpoint(req, res, { origin });
    if ((m = /^\/r\/([A-Za-z0-9_-]{6,40})$/.exec(path)) && req.method === 'GET') return await uploadPage(req, res, { origin, draftId: m[1] });
    if ((m = /^\/r\/([A-Za-z0-9_-]{6,40})\/evidence$/.exec(path))) return await evidenceEndpoint(req, res, { origin, draftId: m[1] });
    return sendJson(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('api/mcp 오류:', e);
    if (!res.headersSent) sendJson(res, 500, { error: 'server_error', message: '서버 오류가 발생했습니다.' });
  }
}
