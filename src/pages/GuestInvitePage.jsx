// src/pages/GuestInvitePage.jsx
// 게스트 초대장 (/g?t=<토큰>). 로그인·가입·앱 설치로 이어지는 것은 두지 않는다. 링크가 곧 신분증이다.
// 규격: _shared/rooms/cardio-loungeap/notes/ux-guest-invite-spec.md
import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import guestInviteService from '../services/guestInviteService';

const WEEKDAYS = '일월화수목금토';
const won = (n) => n.toLocaleString('ko-KR');
const sum = (charges) => charges.reduce((total, c) => total + c.amount, 0);

const parts = (key) => {
  const [y, m, d] = key.split('-').map(Number);
  return { m, d, w: WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] };
};
const longDate = (key) => { const p = parts(key); return `${p.m}월 ${p.d}일(${p.w})`; };
const shortDate = (key) => { const p = parts(key); return `${p.m}월 ${p.d}일`; };

function stayText({ checkIn, checkOut, nights }) {
  if (nights === 0) return `${longDate(checkIn)} · 당일`;
  const out = parts(checkOut);
  const end = parts(checkIn).m === out.m ? `${out.d}일(${out.w})` : longDate(checkOut);
  return `${longDate(checkIn)} – ${end} · ${nights}박`;
}

const Card = ({ title, children }) => (
  <section className="rounded-2xl bg-white border border-gray-200 p-5">
    <h2 className="text-sm font-medium text-gray-500">{title}</h2>
    {children}
  </section>
);

const Account = ({ account }) => {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(account.number);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 카톡 안의 브라우저가 복사를 막으면 번호를 길게 눌러 복사할 수 있다
    }
  };
  return (
    <div className="mt-4 flex items-center justify-between gap-3 rounded-xl bg-gray-50 px-4 py-3">
      <div className="min-w-0">
        <p className="text-[15px] font-semibold text-gray-900 select-text">{account.bank} <span className="whitespace-nowrap">{account.number}</span></p>
        <p className="text-sm text-gray-600">{account.holder}</p>
      </div>
      <button type="button" onClick={copy} className="shrink-0 min-h-11 px-3 rounded-lg border border-gray-300 bg-white text-sm font-medium text-gray-800">
        {copied ? '복사했어요' : '복사'}
      </button>
    </div>
  );
};

const ConfirmedLines = ({ charges }) => charges.length > 0 && (
  <ul className="mt-3 pt-3 border-t border-gray-100 space-y-1 text-sm text-gray-500">
    {charges.map((c) => (
      <li key={c.chargeId}>{c.lines.map((l) => l.label).join(' · ')} {won(c.amount)}원 · {c.status === 'confirmed' ? '확인됐어요' : '보냈다고 알렸어요'}</li>
    ))}
  </ul>
);

const Money = ({ charges, account, hostName, onPaid }) => {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const due = charges.filter((c) => c.status === 'pending');
  const settled = charges.filter((c) => c.status !== 'pending');
  const host = hostName ? `${hostName} 님` : '초대한 분';

  const paid = async () => {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await onPaid(due.map(({ chargeId, amount }) => ({ chargeId, amount })));
    } catch (e) {
      setNotice(e.code === 'amount_changed' ? '금액이 바뀌었어요. 다시 확인해 주세요' : '알리지 못했어요. 다시 눌러 주세요');
    } finally {
      setBusy(false);
    }
  };

  if (due.length) {
    return (
      <Card title="내실 금액">
        <p className="mt-1 text-3xl font-bold text-gray-900 tabular-nums">{won(sum(due))}원</p>
        <p className="mt-1 text-[15px] text-gray-700">{shortDate(due.map((c) => c.dueDate).sort()[0])}까지</p>
        {account && <Account account={account} />}
        <ul className="mt-4 space-y-1.5 text-[15px] text-gray-800">
          {due.flatMap((c) => c.lines.map((l, i) => (
            <li key={`${c.chargeId}-${i}`} className="flex justify-between gap-3">
              <span>{l.label}</span><span className="tabular-nums">{won(l.amount)}</span>
            </li>
          )))}
        </ul>
        <ConfirmedLines charges={settled} />
        <button type="button" onClick={paid} disabled={busy} className="mt-5 w-full min-h-[52px] rounded-xl bg-blue-600 text-white text-base font-bold disabled:bg-gray-300 flex items-center justify-center gap-2">
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}보냈어요
        </button>
        {notice && <p role="alert" className="mt-3 text-sm text-gray-800">{notice}</p>}
      </Card>
    );
  }

  // 확인을 기다리는 것이 있으면 그것만 크게. 이미 확인된 금액을 합치면 방금 보낸 돈과 달라 보인다.
  const waiting = settled.filter((c) => c.status === 'guest_paid');
  const allConfirmed = waiting.length === 0;
  return (
    <Card title="내실 금액">
      <p className="mt-1 text-3xl font-bold text-gray-900 tabular-nums">{won(sum(allConfirmed ? settled : waiting))}원</p>
      <p role="status" className="mt-2 text-[15px] text-gray-800">{allConfirmed ? '확인됐어요. 고맙습니다' : `${host}께 보냈다고 알렸어요`}</p>
      {!allConfirmed && account && <Account account={account} />}
      {!allConfirmed && <ConfirmedLines charges={settled.filter((c) => c.status === 'confirmed')} />}
    </Card>
  );
};

// 한 줄에 안 들어가면 ' · ' 자리에서만 줄을 바꾼다
const ClosedMessage = ({ what, todo }) => (
  <Message><span className="inline-block">{what} ·</span> <span className="inline-block">{todo}</span></Message>
);

const Message = ({ children }) => (
  <div className="min-h-screen bg-gray-50 flex items-center justify-center px-6 text-center text-gray-800 break-keep">
    <div>{children}</div>
  </div>
);

const GuestInvitePage = () => {
  const [params] = useSearchParams();
  const token = params.get('t') || '';
  const [info, setInfo] = useState(null);
  const [error, setError] = useState(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setInfo(await guestInviteService.info(token));
    } catch (e) {
      setError(e);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const opened = !!info;
  useEffect(() => {
    if (opened) guestInviteService.opened(token).catch(() => {});
  }, [opened, token]);

  useEffect(() => { document.title = info?.spaceName ? `${info.spaceName} 초대장` : '초대장'; }, [info?.spaceName]);

  const onPaid = async (charges) => {
    try {
      await guestInviteService.paid(token, charges);
    } catch (e) {
      if (['amount_changed', 'canceled'].includes(e.code)) await load(); // 바뀐 내용을 바로 보여 준다
      throw e;
    }
    const chargeIds = charges.map((c) => c.chargeId);
    setInfo((prev) => ({ ...prev, charges: prev.charges.map((c) => (chargeIds.includes(c.chargeId) ? { ...c, status: 'guest_paid' } : c)) }));
  };

  if (error) {
    const host = error.hostName ? `${error.hostName} 님께` : '초대한 분께';
    if (error.code === 'canceled') return <ClosedMessage what="취소된 초대예요" todo={`${host} 물어보세요`} />;
    if (error.code === 'expired') return <ClosedMessage what="기간이 끝났어요" todo={`${host} 물어보세요`} />;
    if (error.code === 'invalid_link') return <ClosedMessage what="링크가 맞지 않아요" todo="초대한 분께 다시 받아 주세요" />;
    return (
      <Message>
        <p>잠시 뒤 다시 열어 주세요</p>
        <button type="button" onClick={load} className="mt-4 min-h-11 px-5 rounded-xl border border-gray-300 bg-white font-medium">다시 열기</button>
      </Message>
    );
  }
  if (!info) return <Message><Loader2 className="w-6 h-6 animate-spin text-gray-400" aria-label="여는 중" /></Message>;

  const money = info.charges.length > 0 && <Money charges={info.charges} account={info.account} hostName={info.hostName} onPaid={onPaid} />;
  const moneyFirst = info.charges.some((c) => c.status === 'pending'); // 금액을 보러 온 사람이 첫 화면에서 보게

  return (
    <div className="min-h-screen bg-gray-50 flex justify-center">
      <main className="w-full max-w-md px-4 py-6 space-y-3">
        <header className="px-1 pb-1">
          {info.hostName && <p className="text-sm text-gray-600">{info.hostName} 님이 초대했어요</p>}
          <h1 className="text-2xl font-bold text-gray-900">{info.spaceName}</h1>
        </header>
        <Card title="날짜"><p className="mt-1 text-[17px] font-semibold text-gray-900">{stayText(info)}</p></Card>
        {moneyFirst && money}
        {info.entryGuide && <Card title="오시는 길 · 출입"><p className="mt-1 text-[15px] leading-relaxed text-gray-900 whitespace-pre-line break-keep [overflow-wrap:anywhere]">{info.entryGuide}</p></Card>}
        {!moneyFirst && money}
        <Card title="문의"><p className="mt-1 text-[15px] text-gray-900">{info.hostName ? `${info.hostName} 님께` : '초대한 분께'} 연락해 주세요</p></Card>
      </main>
    </div>
  );
};

export default GuestInvitePage;
