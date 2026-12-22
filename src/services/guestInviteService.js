// 게스트 초대장(/g) API. 로그인 없이 링크 토큰으로만 부른다.
async function call(action, token, extra = {}) {
  let res;
  try {
    res = await fetch('/api/guest-invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, token, ...extra }),
    });
  } catch {
    throw Object.assign(new Error('network'), { code: 'network' });
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw Object.assign(new Error(data?.error || 'server'), { code: data?.code || 'server', hostName: data?.detail?.hostName || '' });
  return data;
}

const guestInviteService = {
  info: (token) => call('info', token),
  opened: (token) => call('opened', token),
  /** charges: 화면에 보인 [{ chargeId, amount }] */
  paid: (token, charges) => call('paid', token, { charges }),
};

export default guestInviteService;
