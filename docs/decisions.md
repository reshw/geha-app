# 결정 기록

- 2026-12-21: 영수증 사진 판독·접수·정산은 cardio 와 협업·공유하지 않고 geha(loungeap) 안에서 전부 자체 구현한다 (cardio 연동까지 염두에 두면 프로젝트가 너무 커짐). cardio 가 같은 날 보낸 "cardio 에서 전부 구축" 안은 따르지 않음 — 회신: `inbox/cardio/from-loungeap__261221-receipt-photo-reversal.md`.
- 2026-12-22: (12-21 결정을 뒤집음, 방 `cardio-loungeap` 사용자 결정) 주주는 cardio 앱, 게스트는 loungeap 웹 한 장. 영수증 판독·정산은 cardio 아지트, 게스트 접수·정산 결과 알림톡과 게스트비 계좌 안내는 loungeap. cardio 가 부르는 쓰기 API 모양(설계만, 구현 전): `D:\dev\_shared\rooms\cardio-loungeap\notes\loungeap-write-api.md`.
- 2026-12-22: (방 기안 `lg-alimtalk-pick2` C, `lg-guest-contact` B, `lg-build-start` A) 게스트 알림톡은 승인된 템플릿만 쓴다 — 접수 JH8639, 정산은 주주용 JH8638_V2 를 빌려 쓰고 문의 줄은 방 매니저 번호. loungeap 쪽 구현 시작, 배포·발송은 따로 승인. (`docs/PARTNER_API.md`)
