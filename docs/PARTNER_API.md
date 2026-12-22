# 파트너 API (`/api/partner/*`)

다른 서비스(현재 cardio)가 base 의 데이터를 **서버에서** 읽어 가는 창구. 브라우저에서 부르지 않는다.
요청 경위: `D:\dev\_shared\inbox\_archive\loungeap\` 의 `lounge-occupancy-api` 스레드.

## 연결 추가·변경 — 코드 수정 없이 Vercel 환경변수만

| 변수 | 설명 |
|---|---|
| `LOUNGE_PARTNER_SECRET` | 파트너가 `Authorization: Bearer <값>` 으로 보내는 비밀 값. **쉼표로 여러 개** 가능. `VITE_` 접두 금지 |
| `LOUNGE_PARTNER_SPACES` | 조회를 허용할 spaceId 목록(쉼표 구분). 목록에 없으면 403 |

- **space 추가**: `LOUNGE_PARTNER_SPACES` 에 id 를 덧붙이고 재배포.
- **시크릿 교체**: 새 값을 `LOUNGE_PARTNER_SECRET` 에 먼저 덧붙임(`옛값,새값`) → 파트너가 새 값으로 바꾸면 옛 값 제거.
- 값은 사용자가 양쪽 Vercel 에 직접 넣는다. 문서·inbox·로그에 쓰지 않는다.
- 시크릿이 비어 있으면 모든 요청이 500 으로 막힌다(열려 있지 않음).

## `GET /api/partner/occupancy`

`?space=<spaceId>&from=YYYY-MM-DD&to=YYYY-MM-DD` — 날짜별 게스트 수(남·여·미상). 개인 정보 없음.

- 집계: `spaces/{space}/reserves` 중 `type === 'guest'` 이고 `status` 가 `active`(없는 옛 문서 포함, `canceled` 제외)인 것만.
- 날짜(KST): 숙박은 `checkIn <= D < checkOut`, 당일치기(`nights === 0` 또는 `isDayTrip`)는 `checkIn` 날. 나가는 날은 세지 않는다.
  base 화면의 `dailyStats`(양끝 포함)와 다르다 — 그쪽은 건드리지 않았다.
- 성별: `male`/`female`(대소문자 무관, `M`/`F` 도 인정), 그 외·빈 값은 `unknown`.
- `from`~`to` 모든 날짜를 0명인 날까지 포함. `to - from <= 31`.
- 상태 코드: 200 / 400 파라미터 / 401 인증 / 403 허용 안 된 space / 404 space 없음 / 405 GET 외 / 500 서버 설정 / 502 Firestore 실패.

```json
{ "space": { "id": "…", "name": "…" }, "from": "2026-12-08", "to": "2026-12-14",
  "rule": "checkin<=D<checkout; daytrip=checkin",
  "days": [ { "date": "2026-12-12", "guests": { "total": 3, "male": 1, "female": 2, "unknown": 0 } } ] }
```

## 코드 위치

- `api/partner/occupancy.js` — 핸들러
- `lib/partnerOccupancy.js` — 날짜 계산·범위 검증(순수 함수)
- `lib/partnerAuth.js` — 시크릿 비교(`timingSafeEqual`)·허용 space
- `lib/firebaseAdmin.js` — firebase-admin 초기화 (`settlement-auto-close.js` 와 같은 env)

새 파트너 API 는 `api/partner/<이름>.js` 로 추가하고 `lib/partnerAuth.js` 를 그대로 쓴다.

---

# 게스트 연결 (쓰기)

주주는 cardio 앱, 게스트는 loungeap 초대장 한 장(`/g`)을 쓴다. cardio 가 게스트와 낼 돈을 넣으면 loungeap 이 알림톡과 화면으로 안내한다.
요청·응답 예시와 결정 경위: `D:\dev\_shared\rooms\cardio-loungeap\notes\loungeap-write-api.md`.

| 경로 | 하는 일 | 다시 불렀을 때 |
|---|---|---|
| `POST /api/partner/guests` | 게스트 예약 + 접수 알림톡 | 같은 `requestId` 면 처음 결과를 돌려주고 다시 보내지 않음. 내용이 다르면 409 `request_conflict` |
| `POST /api/partner/guests/cancel` | 취소. 안 보낸 금액도 취소 | 그대로 200 |
| `POST /api/partner/guest-charges` | 낼 돈 받기 + 정산 알림톡(`notify:false` 면 저장만) | 같은 `chargeId`·같은 내용이면 다시 보내지 않음. 바꾸려면 `amend:true` |
| `GET /api/partner/guest-charges?space=&reservation=` 또는 `&since=` | 상태 조회 | |
| `POST /api/partner/guest-charges/confirm` | 멤버가 입금 확인 | 그대로 200 |

- 오류 본문은 `{ error, code, detail? }`. 알림톡이 안 나간 것은 오류가 아니라 200 + `alimtalk: { sent: false, reason }`.
- 앱에서 직접 넣은 예약(`source` 가 `cardio` 가 아님)은 이 API 로 바꿀 수 없다.
- 상한: 방마다 하루 게스트 30명, 예약마다 알림톡 5통.
- 게스트비 입금(Expense)은 만들지 않는다. 수입 장부는 cardio 한 곳이다.
- 알림톡은 승인된 것을 그대로 쓴다: 접수 `JH8639`, 정산 `JH8638_V2`(주주용을 빌려 씀). 정산 버튼 주소가 `/settlement?week=#{주차}` 로 고정이라 `주차` 에 초대장 토큰을 넣고, 앱이 `/g` 로 넘긴다. 2026-12-22 시험 발송 1통에서 NHN 이 토큰을 버튼 주소에 그대로 싣는 것을 확인했다(발송 조회 기준).
- `loungeap → cardio` 알림(`guest_marked_paid`, `invite_opened`)은 `partnerEvents` 에 적은 뒤 보낸다. 실패하면 매시간 정기 작업(`/api/guest-events-retry`)이 모두 6번까지 시도한다.

| 환경변수 | |
|---|---|
| `LOUNGE_PARTNER_WRITE_SECRET`, `LOUNGE_PARTNER_WRITE_SPACES` | 쓰기용 비밀·허용 방. 비어 있으면 쓰기 전체가 막힘 |
| `GUEST_LINK_SECRET` | 초대장 링크 서명(16자 이상). 바꾸면 이미 보낸 링크가 모두 안 열림 |
| `CARDIO_PARTNER_URL`, `CARDIO_PARTNER_SECRET` | cardio 알림 주소·비밀. 비어 있으면 쌓아 두기만 함 |

저장 위치(모두 서버만 읽고 씀): `spaces/{방}/guestCharges`, `spaces/{방}/partnerRequests`, `spaces/{방}/partnerUsage`, `partnerEvents`.
코드: `api/partner/guest.js`(경로), `lib/partner/*`(동작), `src/pages/GuestInvitePage.jsx`(초대장). 테스트: `npm test`.
