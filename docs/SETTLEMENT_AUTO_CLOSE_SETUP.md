# 정산 자동 마감

스페이스마다 정한 주기·시각(한국시간)에 진행중(`active`) 정산 주차를 자동으로 마감(`settled`)한다.
목적은 방장의 수동 마감 작업을 줄이는 것. **마감은 제출을 막지 않는다** — 마감된 주차를 귀속일로
소급 제출하면 앱(`settlementService.submitReceipt`)이 다음 진행중 주차로 넘겨 받는다.

## 구성

```
GitHub Actions (.github/workflows/scheduled-jobs.yml, 매시 17분)
    ↓  Authorization: Bearer $CRON_SECRET
Vercel 함수 /api/settlement-auto-close (api/settlement-auto-close.js)
    ↓  firebase-admin
spaces/{spaceId}/settings/settlement   ← 설정 + 실행 이력
spaces/{spaceId}/settlement/{YYYY-Wxx} ← 주차 정산 문서
```

- GitHub Secret `CRON_SECRET`(= Vercel `CRON_SECRET`), Variable `APP_URL`
- Vercel 환경변수 `FIREBASE_PROJECT_ID`, `FIREBASE_PRIVATE_KEY_ID`, `FIREBASE_PRIVATE_KEY`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_CLIENT_ID`
- 설정 화면: 앱 → 더보기 → 정산 자동화 설정 (`SettlementSchedulePage`)

## 동작

GitHub 스케줄은 수십 분씩 늦거나 건너뛰기도 하므로 "지금이 마감 시각인가"를 비교하지 않는다.
호출될 때마다 스페이스별로:

1. 설정의 **가장 최근 마감 예정 시각**(지금 이전)을 구한다. 그 달에 없는 날짜(31일, 2/29)는 말일로 맞춘다.
2. `lastAutoCloseScheduledFor` 가 그 시각 이상이면 이미 처리됨 → 건너뜀.
3. 설정 저장 시각(`updatedAt`)보다 이전의 마감 시각이면 소급하지 않음 → 건너뜀.
4. 마감 대상 주차를 정하고, 그 주차 **이하**의 `active` 주차를 모두 `settled` 로 바꾼다.
   - 매주: 마감 시각 하루 전이 속한 주차 (월 18:00 → 지난주, 일 22:00 → 이번 주)
   - 매달·매년: 마감일이 속한 주의 지난주 (월말·연말을 걸친 주를 중간에 닫지 않음)
5. 설정 문서에 `lastAutoCloseScheduledFor`, `lastAutoClosedAt`, `lastAutoClosedWeekIds` 를 남긴다.

그래서 호출이 늦거나 빠져도 다음 호출에서 따라잡고, 같은 마감 시각을 두 번 처리하지 않는다.
실제 마감은 설정 시각 이후 대략 1~2시간 안에 일어난다.

마감된 주차 문서에는 `autoSettled: true`, `autoSettledScheduledFor`, `settledBySchedule` 가 붙는다.
주차 ID 는 앱과 같은 ISO 8601 방식(한국 날짜 기준).

수동 마감(`settleWeek`)과 달리 재계산과 알림톡 발송은 하지 않는다. 상태만 바꾼다.

## 응답과 실패

응답 JSON 의 `results` 에는 자동화가 켜진 스페이스만 나온다. status 값:
`settled`, `nothing_to_close`, `already_done`, `before_enabled`, `dry_run`, `error`.

한 스페이스라도 `error` 면 HTTP 500 → 워크플로 실패 → alertcenter 가 잡는다.

## 확인·테스트

쓰기 없이 무엇을 마감할지 보기 (`dryRun=1`):

```bash
curl -H "Authorization: Bearer $CRON_SECRET" "$APP_URL/api/settlement-auto-close?dryRun=1"
```

GitHub → Actions → Scheduled jobs → Run workflow (job: settlement-auto-close) 로 수동 실행할 수 있다.
실행 로그의 응답 JSON 이 곧 결과다.
