# AI 채팅으로 영수증 등록 (MCP)

Claude·ChatGPT 같은 AI 앱에 영수증 사진을 올리고 "정산 올려줘"라고 말하면 등록되게 하는 서버.
목적은 영수증 **품목을 전부** 기록하는 것. 지금 앱에서는 "장보기 87,000" 한 줄로 대충 올라오는 경우가 많다.

## 흐름

1. 멤버가 `https://<도메인>/mcp-key` 에서 카카오로 로그인 → **개인 연결 주소**(`https://<도메인>/mcp/lk_…`)를 받는다.
2. AI 앱 커스텀 커넥터에 그 주소를 넣는다 (한 번만).
3. 채팅에 영수증 사진 + "철수·영희랑 나눠" → AI 가 품목 줄을 모두 읽어 도구를 부른다.
4. 서버 검사: **품목 합계 = 영수증 합계**, 단가×수량 = 금액. 틀리면 거부하고 AI 가 다시 읽는다.
5. 통과하면 **초안**만 생기고 업로드 링크(`/r/<초안>`)를 돌려준다. 아직 정산에 안 들어간다.
6. 링크에서 같은 사진을 올리면 서버가 사진을 직접 판독(OpenAI)해 **합계·날짜가 맞을 때만** 등록한다.
   같은 사진 재사용, 같은 날짜·금액 중복도 막는다.

증빙 없이 말로만 등록하는 경로는 없다. 등록된 영수증의 금액은 AI 로 못 바꾸고(삭제 후 재등록), 분담자·돈 낸 사람·메모만 바꿀 수 있다.

## 배포 전에 할 일

### 1. Vercel 환경변수

| 변수 | 필수 | 설명 |
|---|---|---|
| `MCP_AUTH_SECRET` | ✅ 새로 | 32자 이상 임의 문자열. 업로드 링크·로그인 state 서명용. `openssl rand -base64 48` |
| `OPENAI_API_KEY` | ✅ 확인 | 사진 판독에 사용. **로컬 `.env` 의 키는 만료됨** — Vercel 쪽 키가 유효한지 확인 |
| `FIREBASE_PROJECT_ID` / `FIREBASE_CLIENT_EMAIL` / `FIREBASE_PRIVATE_KEY` | 기존 | 자동 마감 함수와 같은 값 |
| `VITE_CLOUDINARY_CLOUD_NAME` / `VITE_CLOUDINARY_UPLOAD_PRESET` | 기존 | 업로드 페이지가 앱과 같은 unsigned preset 사용 |
| `VITE_KAKAO_REST_API_KEY` | 기존 | 카카오 로그인 (`KAKAO_REST_API_KEY` 가 있으면 그걸 우선) |
| `APP_BASE_URL` 또는 `MCP_PUBLIC_ORIGIN` | 권장 | 예: `https://base.scnd.kr`. 없으면 요청 Host 사용 |
| `KAKAO_CLIENT_SECRET` | 선택 | 카카오 콘솔에서 Client Secret 을 켰을 때만 |
| `MCP_VERIFY_MODEL` | 선택 | 판독 모델. 기본 `gpt-4o-mini` |

### 2. 카카오 개발자 콘솔

카카오 로그인 → Redirect URI 에 추가: `https://<도메인>/mcp-key/callback`

## 사용자 안내 (연결)

- **Claude**: claude.ai 웹 → 설정 → 커넥터 → 커스텀 커넥터 추가 → URL 에 연결 주소. 휴대폰 앱에서도 바로 동작.
- **ChatGPT**: chatgpt.com 웹 → 설정 → 앱 → 개발자 모드 → 만들기 → URL, 인증 "없음". 유료 플랜 필요.
- 주소를 잃어버리면 `/mcp-key` 에서 재발급(이전 주소는 끊김). 연결 끊기도 같은 페이지.

## 도구

| 도구 | 하는 일 |
|---|---|
| `list_my_spaces`, `list_members` | 스페이스·멤버(이름→userId) |
| `get_settlement`, `get_settlement_receipt` | 주간 정산 현황, 영수증 상세(품목 줄 포함) |
| `create_settlement_receipt` | 정산 영수증 초안 (품목 줄·분담자) |
| `update_settlement_receipt`, `delete_settlement_receipt` | 내가 올린 영수증 분담자·돈 낸 사람·메모 수정 / 삭제 (마감 주차 불가) |
| `create_expense_request`, `create_income_record` | 공금 지출 청구 / 입금 등록 초안 (재정 권한 필요) |
| `get_finance` | 공금 잔액·청구 내역 |
| `get_draft`, `list_my_drafts`, `cancel_draft` | 초안 상태·거부 사유 확인, 취소 |

승인·반려, 접수마감, 입금·송금 확인 같은 매니저 기능은 앱에서 한다.

## 데이터

정산 영수증(`spaces/{id}/settlement/{week}/receipts/{id}`)에 필드 추가 — 기존 `items`(분담 묶음)와 정산 계산은 그대로:
- `lineItems`: 영수증 원본 줄 `[{ name, quantity, unitPrice, amount, group }]` (`group` = `items` 순번)
- `store`, `receiptTotal`, `source: 'mcp'`, `evidence`(판독 결과·사진 해시)

공금(`spaces/{id}/Expense/{id}`)에도 `store`, `receiptTotal`, `source`, `evidence` 추가.

새 컬렉션: `mcpKeys`(키 해시 → userId), `mcpDrafts`(초안, 24시간), `mcpEvidence`(사용된 사진 해시). `users/{id}.mcpKeyHash`.

## 코드

- `api/mcp.js` — 함수 1개가 `/mcp`, `/mcp-key`, `/r/*` 를 모두 처리 (Hobby 함수 수 제한 대비). 경로는 `vercel.json` rewrites.
- `lib/mcp/` — `tools.js`(도구), `settlement.js`·`expense.js`(앱 서비스 로직을 Admin SDK·KST 기준으로 옮김), `drafts.js`(초안→대조→확정), `verify.js`(사진 판독), `keys.js`(연결 주소), `uploadPage.js`.
- 프로토콜: Streamable HTTP, 상태 없음(JSON 응답, GET/DELETE 는 405), 공식 SDK `@modelcontextprotocol/sdk` 1.32 (프로토콜 2025-11-25).

## 주의

- 개인 키가 URL 에 들어 있어 Vercel 요청 로그에 남는다. 소규모 내부용이라 허용.
- 정산 로직을 앱(`src/services/settlementService.js`)과 서버(`lib/mcp/settlement.js`) 두 곳에 두고 있다. 1/n 계산·주차·마감 규칙을 바꾸면 둘 다 고칠 것.
