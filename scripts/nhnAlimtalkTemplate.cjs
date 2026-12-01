/**
 * NHN Cloud 알림톡 템플릿 관리 (게스트 예약 확정 V2 — 방별 출입 안내)
 *
 * 준비: 로컬 .env 에 NHN_APPKEY, NHN_SECRET_KEY, NHN_SENDER_KEY 를 넣는다 (.env 는 git 제외).
 *
 *   node scripts/nhnAlimtalkTemplate.cjs list                 # 등록된 템플릿 목록 (코드·이름·상태)
 *   node scripts/nhnAlimtalkTemplate.cjs show JH8636          # 템플릿 하나의 본문·버튼 보기
 *   node scripts/nhnAlimtalkTemplate.cjs categories           # 템플릿 카테고리 코드 목록
 *   node scripts/nhnAlimtalkTemplate.cjs register <코드> [카테고리코드]   # V2 템플릿 등록
 *   node scripts/nhnAlimtalkTemplate.cjs status <코드>         # 검수 상태 확인
 *
 * 검수 통과 후 Vercel 환경변수 NHN_TEMPLATE_GUEST_CONFIRM_V2=<코드> 를 넣으면 앱이 V2로 발송한다.
 */
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });

const BASE = process.env.NHN_API_URL || 'https://kakaotalk-bizmessage.api.nhncloudservice.com';
const { NHN_APPKEY, NHN_SECRET_KEY, NHN_SENDER_KEY } = process.env;

// 승인된 JH8636 과 같은 문안·변수에서 방마다 다른 부분만 바꾼 것
// - "[현관 번호] : #{도어번호}11*" → 방 설정의 #{출입안내}
// - 부가정보의 308호 전용 공지사항·방장 연락처는 뺌 (필요하면 출입안내 문구에 방장이 적는다)
// - 버튼 링크는 현재 배포 주소(Vercel)
const APP_URL = 'https://loungeap.vercel.app/';
const V2_CONTENT = `#{성명}님!
#{라운지명} 게스트 예약되었습니다.

[예약안내]
· 입실일 : #{입실일}
· 퇴실일 : #{퇴실일}
   - #{박수}박 #{일수}일

[이용료]
· 게스트 비용 : #{비용}원(#{단가}만원/1박)
· #{은행명} #{계좌번호} #{예금주}

[출입안내]
#{출입안내}`;

async function api(method, path, body) {
  if (!NHN_APPKEY || !NHN_SECRET_KEY) throw new Error('.env 에 NHN_APPKEY / NHN_SECRET_KEY 가 없습니다.');
  const res = await fetch(`${BASE}/alimtalk/v2.3/appkeys/${NHN_APPKEY}${path}`, {
    method,
    headers: { 'X-Secret-Key': NHN_SECRET_KEY, 'Content-Type': 'application/json;charset=UTF-8' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.header?.isSuccessful === false) {
    throw new Error(`${method} ${path} 실패 (${res.status}): ${JSON.stringify(json.header || json)}`);
  }
  return json;
}

const needSender = () => {
  if (!NHN_SENDER_KEY) throw new Error('.env 에 NHN_SENDER_KEY 가 없습니다.');
  return NHN_SENDER_KEY;
};

const STATUS = { TSC01: '요청', TSC02: '검수 중', TSC03: '승인', TSC04: '반려' };

(async () => {
  const [cmd, arg1, arg2] = process.argv.slice(2);

  if (cmd === 'list') {
    const r = await api('GET', `/senders/${needSender()}/templates?pageSize=100`);
    for (const t of r.templateListResponse?.templates || []) {
      console.log(t.templateCode, '|', t.templateName, '|', STATUS[t.status] || t.status || t.templateStatus);
    }
  } else if (cmd === 'show' || cmd === 'status') {
    const r = await api('GET', `/senders/${needSender()}/templates?templateCode=${encodeURIComponent(arg1)}`);
    const t = r.templateListResponse?.templates?.[0];
    if (!t) return console.log('템플릿 없음:', arg1);
    if (cmd === 'status') {
      console.log(t.templateCode, STATUS[t.status] || t.status, JSON.stringify(t.comments || []));
    } else {
      const { senderKey, ...rest } = t; // 발신 키는 출력하지 않음
      console.log(JSON.stringify(rest, null, 2));
    }
  } else if (cmd === 'categories') {
    const r = await api('GET', '/template/categories');
    for (const c of r.categories || []) {
      for (const s of c.subCategories || []) console.log(s.code, '|', c.name, '>', s.name);
    }
  } else if (cmd === 'register') {
    if (!arg1) throw new Error('템플릿 코드를 지정하세요. 예: register JH8639');
    const body = {
      templateCode: arg1,
      templateName: '게스트 예약 안내 (방별 출입안내)',
      templateContent: V2_CONTENT,
      templateMessageType: 'BA',
      templateEmphasizeType: 'TEXT',
      templateTitle: '게스트 예약 안내',
      templateSubtitle: 'Loungeap',
      buttons: [{ ordering: 1, type: 'WL', name: '예약 내역 확인', linkMo: APP_URL, linkPc: APP_URL }],
      securityFlag: true, // 현관 비번이 들어갈 수 있어 PC 카톡에는 노출하지 않음
      ...(arg2 ? { categoryCode: arg2 } : {}),
    };
    const r = await api('POST', `/senders/${needSender()}/templates`, body);
    console.log('등록 완료:', JSON.stringify(r.header));
  } else if (cmd === 'preview') {
    console.log(V2_CONTENT);
  } else {
    console.log('사용법: list | show <코드> | categories | register <코드> [카테고리] | status <코드> | preview');
  }
})().catch((e) => {
  console.error('❌', e.message);
  process.exit(1);
});
