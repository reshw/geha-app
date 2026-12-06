# 파트너 읽기 API (`/api/partner/*`)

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
