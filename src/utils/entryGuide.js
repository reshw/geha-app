// 게스트 예약 확정 알림톡의 "출입 안내" 문구 만들기
//
// 방마다 출입 방식이 달라서 방 설정(게스트 정책)으로 정한다.
// - phone_last4: 방장이 도어락 앱에서 기간 한정 비번(게스트 휴대폰 뒷자리 4자리 + 접미사)을 세팅하는 방
// - custom: 방장이 적은 문구를 그대로 안내 (기본값)

export const ENTRY_GUIDE_MODES = {
  PHONE_LAST4: 'phone_last4',
  CUSTOM: 'custom',
};

export const DEFAULT_ENTRY_GUIDE_TEXT = '입실 전 방장에게 출입 방법을 문의해 주세요.';

// 알림톡 변수 하나에 들어가므로 길이를 제한한다
export const ENTRY_GUIDE_TEXT_MAX = 100;

export const phoneLast4 = (phone) => String(phone || '').replace(/[^0-9]/g, '').slice(-4);

/**
 * @param {object} policy - { entryGuideMode, entryGuideSuffix, entryGuideText }
 * @param {string} phone - 게스트 휴대폰 번호
 * @returns {string} 출입 안내 문구
 */
export function buildEntryGuide(policy, phone) {
  const mode = policy?.entryGuideMode || ENTRY_GUIDE_MODES.CUSTOM;
  const extra = String(policy?.entryGuideText || '').trim();

  if (mode === ENTRY_GUIDE_MODES.PHONE_LAST4) {
    const last4 = phoneLast4(phone);
    if (last4.length === 4) {
      const line = `현관 비밀번호 ${last4}${policy?.entryGuideSuffix || ''} (입실일~퇴실일에만 사용 가능)`;
      return extra ? `${line} / ${extra}` : line;
    }
    // 번호를 못 뽑으면 비번 대신 문의 안내
    return extra || DEFAULT_ENTRY_GUIDE_TEXT;
  }

  return extra || DEFAULT_ENTRY_GUIDE_TEXT;
}

// 기존 템플릿(JH8636)은 "[현관 번호] : #{도어번호}11*" 로 고정돼 있어서
// 휴대폰 뒷자리 + "11*" 방식인 방에만 그대로 쓸 수 있다.
export function isCompatibleWithLegacyTemplate(policy) {
  return policy?.entryGuideMode === ENTRY_GUIDE_MODES.PHONE_LAST4
    && (policy?.entryGuideSuffix || '') === '11*'
    && !String(policy?.entryGuideText || '').trim();
}
