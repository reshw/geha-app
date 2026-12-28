// src/pages/ReceiptScanPage.jsx
// 영수증 접수: 사진 판독 → ① 품목 + 인원수 → ② 품목별 인원 고르기(검색) → 제출
//  · 결제자는 사진만 올리고 나가도 된다 ("접수 대기"). 마무리는 다른 멤버가 이어서 할 수 있다.
//  · 사진 없이 직접 입력해도 접수된다 (증빙 없음으로 표시).
//  · 합계는 사진(또는 직접 입력한 합계)으로 고정되고, 줄 금액 합계가 같아야 다음 단계로 간다.
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { doc, getDoc } from 'firebase/firestore';
import { db } from '../config/firebase';
import { ArrowLeft, Camera, PenLine, Plus, Trash2, Check, Clock, Loader2, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import useStore from '../store/useStore';
import authService from '../services/authService';
import reservationService from '../services/reservationService';
import receiptScanService, { uploadReceiptImage } from '../services/receiptScanService';
import LoginOverlay from '../components/auth/LoginOverlay';
import {
  todayKst, blankLine, linesFromScan, normalizeLine, parseAmount, parseCount, formatWon, checkItems, checkPeople, calcShares, linesForServer, previewEvidence, EVIDENCE_LABEL,
} from '../utils/receiptScanLogic';

const STEPS = ['품목 · 인원수', '인원 고르기'];
const TONE = { green: 'bg-green-50 text-green-700 border-green-200', amber: 'bg-amber-50 text-amber-800 border-amber-200', gray: 'bg-gray-50 text-gray-600 border-gray-200' };

const Chip = ({ active, onClick, children, disabled }) => (
  <button
    type="button"
    disabled={disabled}
    onClick={onClick}
    className={`px-3 py-1.5 rounded-full text-sm border transition-colors ${active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'} ${disabled ? 'opacity-50' : ''}`}
  >
    {children}
  </button>
);

// 프로필 사진 (없으면 이름 첫 글자)
const Avatar = ({ member, size = 24 }) => (member?.profileImage
  ? <img src={member.profileImage} alt="" style={{ width: size, height: size }} className="rounded-full object-cover bg-gray-100 flex-shrink-0" />
  : <span style={{ width: size, height: size, fontSize: size * 0.45 }} className="rounded-full bg-gray-200 text-gray-600 flex items-center justify-center flex-shrink-0 font-medium">{(member?.displayName || '?').slice(0, 1)}</span>);

// 이름 검색으로 사람 추가 — 최근 방문한 사람이 위에 나온다. 고른 사람은 이름 목록으로 보이고 ✕ 로 뺀다.
const PersonPicker = ({ members, selected, nameOf, lastVisit, onAdd, onRemove }) => {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const query = q.trim();
  const candidates = members.filter((m) => !selected.includes(m.userId) && (!query || m.displayName.includes(query)));
  const add = (id) => { onAdd(id); setQ(''); };
  return (
    <div>
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-2 mb-2 text-sm text-gray-900">
          {selected.map((id) => (
            <span key={id} className="inline-flex items-center gap-1.5">
              <Avatar member={members.find((m) => m.userId === id)} size={24} />
              {nameOf(id)}
              <button type="button" onClick={() => onRemove(id)} className="text-gray-400 hover:text-red-500" aria-label={`${nameOf(id)} 빼기`}><X className="w-3.5 h-3.5" /></button>
            </span>
          ))}
        </div>
      )}
      <div className="relative">
        <input
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={(e) => { if (e.key === 'Enter' && candidates[0]) { e.preventDefault(); add(candidates[0].userId); } }}
          placeholder="이름 검색해서 추가"
          className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm"
        />
        {open && candidates.length > 0 && (
          <ul className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-auto bg-white border border-gray-200 rounded-lg shadow-lg divide-y divide-gray-100">
            {candidates.map((m) => (
              <li key={m.userId}>
                <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => add(m.userId)} className="w-full px-3 py-2 flex items-center justify-between text-left text-sm hover:bg-gray-50">
                  <span className="flex items-center gap-2 text-gray-900"><Avatar member={m} size={28} />{m.displayName}{m.nickname && m.nickname !== m.displayName && <span className="text-xs text-gray-400">({m.nickname})</span>}</span>
                  <span className="text-xs text-gray-400">{lastVisit[m.userId] ? `${lastVisit[m.userId].slice(5).replace('-', '/')} 방문` : ''}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
};

const ReceiptScanPage = () => {
  const navigate = useNavigate();
  const { user, isLoggedIn } = useAuth();
  const { selectedSpace } = useStore();
  const me = user ? String(user.id) : '';
  const spaceId = selectedSpace?.id;

  const [stage, setStage] = useState('entry'); // entry | step1 | step2 | done
  const [maxStep, setMaxStep] = useState(1);
  const [members, setMembers] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [loadingEntry, setLoadingEntry] = useState(true);
  const [busy, setBusy] = useState(''); // '' | 'scan' | 'open' | 'submit'
  const [notice, setNotice] = useState('');

  // 접수 내용
  const [paidBy, setPaidBy] = useState('');
  const [draftId, setDraftId] = useState(null);
  const [imageUrl, setImageUrl] = useState('');
  const [scan, setScan] = useState(null);
  const [usedDate, setUsedDate] = useState(todayKst());
  const [store, setStore] = useState('');
  const [memo, setMemo] = useState('');
  const [totalStr, setTotalStr] = useState('');
  const [totalEditable, setTotalEditable] = useState(true);
  const [defaultCount, setDefaultCount] = useState('2');
  const [lastVisit, setLastVisit] = useState({}); // userId → 최근 방문일 (YYYY-MM-DD)
  const [lines, setLines] = useState([]);
  const [showPhoto, setShowPhoto] = useState(false);
  const [result, setResult] = useState(null);
  const fileRef = useRef(null);

  const nameOf = (id) => members.find((m) => m.userId === id)?.displayName || '이름 없음';
  // 최근 방문한 사람이 앞. 방문 기록이 없으면 이름순
  const orderedMembers = useMemo(() => [...members].sort((a, b) => {
    const va = lastVisit[a.userId] || '';
    const vb = lastVisit[b.userId] || '';
    if (va !== vb) return va < vb ? 1 : -1;
    return a.displayName.localeCompare(b.displayName, 'ko');
  }), [members, lastVisit]);
  const receiptTotal = parseAmount(totalStr);
  const itemsCheck = useMemo(() => checkItems(lines, receiptTotal), [lines, receiptTotal]);
  const peopleCheck = useMemo(() => checkPeople(lines), [lines]);
  const shares = useMemo(() => calcShares(lines), [lines]);

  // ── 진입: 멤버와 접수 대기 목록 ──
  const loadEntry = async () => {
    if (!spaceId || !me) return;
    setLoadingEntry(true);
    try {
      const since = new Date(); since.setDate(since.getDate() - 90);
      const [m, d, rs] = await Promise.all([
        authService.getSpaceMembers(spaceId),
        receiptScanService.list(me, spaceId).catch((e) => { console.error('접수 대기 목록 실패:', e); return { drafts: [] }; }),
        reservationService.getAllReservations(spaceId, since).catch(() => []),
      ]);
      const now = new Date();
      const visits = {};
      rs.forEach((r) => {
        if (!r.userId || r.checkIn > now) return;
        const day = r.checkIn.toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' });
        const id = String(r.userId);
        if (!visits[id] || visits[id] < day) visits[id] = day;
      });
      setLastVisit(visits);
      // 카카오 닉네임(지오니) 대신 실명(김지원)으로 보여준다. 실명이 없는 사람만 기존 이름.
      const named = await Promise.all(m.map(async (x) => {
        try {
          const u = await getDoc(doc(db, 'users', x.userId));
          const real = (u.exists() && u.data().realName || '').trim();
          return real ? { ...x, displayName: real, nickname: x.displayName } : x;
        } catch {
          return x;
        }
      }));
      setMembers(named);
      setDrafts(d.drafts);
    } finally {
      setLoadingEntry(false);
    }
  };

  useEffect(() => {
    if (spaceId && me) {
      setPaidBy((p) => p || me);
      loadEntry();
    }
  }, [spaceId, me]);

  // ── 작업 상태 ──
  const work = useMemo(() => ({ step: stage, usedDate, store, memo, totalStr, totalEditable, defaultCount, lines }), [stage, usedDate, store, memo, totalStr, totalEditable, defaultCount, lines]);

  // 접수 대기 건은 작업 중 임시저장한다 (다른 사람이 이어받을 수 있게)
  useEffect(() => {
    if (!draftId || !stage.startsWith('step')) return undefined;
    const t = setTimeout(() => { receiptScanService.save(me, spaceId, draftId, work, paidBy).catch((e) => console.warn('임시저장 실패:', e.message)); }, 1500);
    return () => clearTimeout(t);
  }, [work, draftId, paidBy]);

  const resetForm = () => {
    setDraftId(null); setImageUrl(''); setScan(null); setStore(''); setMemo(''); setTotalStr(''); setTotalEditable(true);
    setLines([]); setUsedDate(todayKst()); setMaxStep(1); setNotice(''); setResult(null);
  };

  const startManual = () => {
    resetForm();
    const n = new Set([me, paidBy]).size;
    setDefaultCount(String(n));
    setLines([blankLine(n)]);
    setStage('step1');
  };

  // 서버 초안 → 화면 상태
  const openDraft = (d, { fresh = false } = {}) => {
    const s = d.scan;
    const dc = d.work?.defaultCount || d.work?.defaultSplit?.length || new Set([me, d.payerId]).size;
    setDraftId(d.draftId); setImageUrl(d.imageUrl); setScan(s); setPaidBy(d.payerId); setDefaultCount(String(dc));
    if (d.work?.lines?.length) {
      setUsedDate(d.work.usedDate || todayKst()); setStore(d.work.store || ''); setMemo(d.work.memo || '');
      setTotalStr(d.work.totalStr || ''); setTotalEditable(d.work.totalEditable ?? true); setLines(d.work.lines.map((l) => normalizeLine(l, dc)));
      const step = Math.min(2, Number(String(d.work.step || 'step1').replace('step', '')) || 1);
      setMaxStep(step); setStage(`step${step}`);
      setNotice(d.workByName && d.workByName !== user?.displayName ? `${d.workByName}님이 하던 작업을 이어서 합니다.` : '');
    } else {
      const date = s?.date && /^\d{4}-\d{2}-\d{2}$/.test(s.date) && s.date <= todayKst() ? s.date : todayKst();
      setUsedDate(date); setStore(s?.store || ''); setMemo('');
      setTotalStr(s?.total != null ? String(s.total) : ''); setTotalEditable(s?.total == null);
      setLines(linesFromScan(s, dc).length ? linesFromScan(s, dc) : [blankLine(dc)]);
      setMaxStep(1); setStage('step1');
      const parts = [];
      if (d.scanError) parts.push(d.scanError);
      else if (s && !s.sumMatches && s.lineItems.length) parts.push('읽은 품목 합계가 영수증 합계와 다릅니다. 사진을 보며 고쳐주세요.');
      if (s?.derivedTotal) parts.push('사진에 합계가 없어 거래 금액을 합산했습니다.');
      if (s && s.kind === 'other') parts.push('영수증이 아닌 사진으로 보입니다. 확인해주세요.');
      setNotice(parts.join(' '));
    }
    if (fresh) setShowPhoto(false);
  };

  const onPickPhoto = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBusy('scan'); setNotice('');
    try {
      const url = await uploadReceiptImage(file);
      const res = await receiptScanService.scan(me, spaceId, url, paidBy);
      if (res.reused) alert('이미 올라와 있는 사진이라 기존 접수 대기 건을 엽니다.');
      openDraft(res.draft, { fresh: true });
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy('');
    }
  };

  const resumeDraft = async (id) => {
    setBusy('open');
    try {
      const res = await receiptScanService.get(me, spaceId, id);
      openDraft(res.draft);
    } catch (err) {
      alert(err.message);
      loadEntry();
    } finally {
      setBusy('');
    }
  };

  const discard = async (d) => {
    if (!window.confirm('이 접수 대기 건을 버릴까요? 사진은 등록되지 않습니다.')) return;
    try {
      await receiptScanService.discard(me, spaceId, d.draftId);
      setDrafts((prev) => prev.filter((x) => x.draftId !== d.draftId));
    } catch (err) {
      alert(err.message);
    }
  };

  // ── 줄 편집 ──
  const patchLine = (id, patch) => setLines((prev) => prev.map((l) => (l.id === id ? { ...l, ...patch } : l)));
  const removeLine = (id) => setLines((prev) => (prev.length > 1 ? prev.filter((l) => l.id !== id) : prev));
  // 새 줄은 바로 위 줄의 인원수를 이어받는다
  const addLine = (amount) => setLines((prev) => [...prev, { ...blankLine(parseCount(prev[prev.length - 1]?.count) || parseCount(defaultCount) || 2), amount: amount ? String(amount) : '' }]);
  const flipSign = (l) => { const n = parseAmount(l.amount); if (!Number.isNaN(n)) patchLine(l.id, { amount: String(-n) }); };
  // 기본 인원수를 바꾸면 모든 줄에 한꺼번에 반영
  const changeDefaultCount = (v) => { setDefaultCount(v); setLines((prev) => prev.map((l) => (l.excluded ? l : { ...l, count: v }))); };

  // 2단계: 사람을 더하거나 빼면 인원수도 따라 맞춘다 (예: 위와 같음 → 한두 명 빼기)
  const setPeople = (lineId, ids) => setLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, splitAmong: ids, count: String(ids.length) } : l)));
  const addPerson = (lineId, id) => setLines((prev) => prev.map((l) => (l.id !== lineId || l.splitAmong.includes(id) ? l : { ...l, splitAmong: [...l.splitAmong, id], count: String(l.splitAmong.length + 1) })));
  const removePerson = (lineId, id) => setLines((prev) => prev.map((l) => (l.id !== lineId ? l : { ...l, splitAmong: l.splitAmong.filter((x) => x !== id), count: String(Math.max(1, l.splitAmong.length - 1)) })));
  const markHighlight = (mode) => setLines((prev) => prev.map((l) => ({ ...l, excluded: mode === 'only' ? !l.highlighted : mode === 'except' ? l.highlighted : false })));

  const goStep = (n) => { if (n <= maxStep) setStage(`step${n}`); };
  const stepNo = stage.startsWith('step') ? Number(stage.slice(4)) : 0;
  const next = () => {
    if (stepNo === 1 && itemsCheck.ok) { setMaxStep((m) => Math.max(m, 2)); setStage('step2'); window.scrollTo(0, 0); }
  };

  const leaveForLater = async () => {
    try {
      await receiptScanService.save(me, spaceId, draftId, work, paidBy);
    } catch (err) {
      alert(err.message);
      return;
    }
    navigate('/settlement');
  };

  const submit = async (allowDuplicate = false) => {
    setBusy('submit');
    try {
      const res = await receiptScanService.confirm(me, spaceId, {
        draftId, usedDate, store, memo, paidBy, receiptTotal, lines: linesForServer(lines), allowDuplicate,
      });
      if (res.status === 'duplicate') {
        if (window.confirm(`${res.message}\n\n그래도 등록할까요?`)) { await submit(true); return; }
        setBusy('');
        return;
      }
      setResult(res); setStage('done');
    } catch (err) {
      alert(err.message);
    } finally {
      setBusy('');
    }
  };

  // ── 화면 ──
  if (!isLoggedIn) return <LoginOverlay />;
  if (!selectedSpace) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <p className="text-gray-600 text-center">스페이스를 먼저 선택해주세요.</p>
      </div>
    );
  }

  const evidence = previewEvidence({ hasDraft: !!draftId, scan, receiptTotal });
  const hasHighlight = lines.some((l) => l.highlighted);
  const today = todayKst();

  const header = (title, onBack) => (
    <div className="bg-white border-b border-gray-200 sticky top-0 z-10">
      <div className="px-4 py-3 flex items-center gap-3">
        <button onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center hover:bg-gray-100" aria-label="뒤로">
          <ArrowLeft className="w-6 h-6 text-gray-700" />
        </button>
        <h1 className="text-lg font-bold text-gray-900">{title}</h1>
      </div>
      {stepNo > 0 && (
        <div className="px-4 pb-3 flex items-center gap-2">
          {STEPS.map((label, i) => {
            const n = i + 1;
            const reachable = n <= maxStep;
            return (
              <button key={label} onClick={() => goStep(n)} disabled={!reachable} className={`flex-1 py-1.5 rounded-lg text-sm font-medium border ${n === stepNo ? 'bg-blue-600 text-white border-blue-600' : reachable ? 'bg-white text-gray-700 border-gray-300' : 'bg-gray-50 text-gray-400 border-gray-200'}`}>
                {n} {label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );

  // 진입
  if (stage === 'entry') {
    return (
      <div className="min-h-screen bg-gray-50 pb-10">
        {header('영수증 접수', () => navigate('/settlement'))}
        <div className="p-4 space-y-4">
          <div className="bg-white rounded-xl p-4 shadow-sm">
            <h3 className="font-bold text-gray-900 mb-2">누가 결제했나요?</h3>
            <select value={paidBy} onChange={(e) => setPaidBy(e.target.value)} className="w-full px-3 py-2 border border-gray-300 rounded-lg bg-white">
              {orderedMembers.map((m) => (
                <option key={m.userId} value={m.userId}>{m.userId === me ? `나 (${m.displayName})` : m.displayName}</option>
              ))}
            </select>
            <p className="text-xs text-gray-500 mt-2">내가 대신 올려도 됩니다. 결제한 사람 기준으로 정산됩니다.</p>
          </div>

          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onPickPhoto} />
          <button onClick={() => fileRef.current?.click()} disabled={!!busy} className="w-full bg-blue-600 text-white rounded-xl p-5 flex items-center gap-4 shadow-sm active:scale-[0.99] disabled:opacity-60">
            {busy === 'scan' ? <Loader2 className="w-8 h-8 animate-spin" /> : <Camera className="w-8 h-8" />}
            <div className="text-left">
              <div className="font-bold text-lg">{busy === 'scan' ? '사진을 읽는 중...' : '사진으로 접수'}</div>
              <div className="text-sm text-blue-100">영수증·카드전표 사진을 올리면 품목을 자동으로 읽어요</div>
            </div>
          </button>
          <button onClick={startManual} disabled={!!busy} className="w-full bg-white border border-gray-300 rounded-xl p-5 flex items-center gap-4 shadow-sm active:scale-[0.99]">
            <PenLine className="w-8 h-8 text-gray-600" />
            <div className="text-left">
              <div className="font-bold text-lg text-gray-900">직접 입력</div>
              <div className="text-sm text-gray-500">사진이 없거나 증빙이 어려울 때 (증빙 없음으로 표시)</div>
            </div>
          </button>

          <div className="bg-white rounded-xl p-4 shadow-sm">
            <h3 className="font-bold text-gray-900 mb-3 flex items-center gap-2"><Clock className="w-5 h-5 text-blue-600" />접수 대기 {drafts.length > 0 && <span className="text-blue-600">{drafts.length}건</span>}</h3>
            {loadingEntry ? (
              <p className="text-sm text-gray-500">불러오는 중...</p>
            ) : drafts.length === 0 ? (
              <p className="text-sm text-gray-500">사진만 올려둔 영수증이 여기에 표시됩니다. 다른 멤버가 올린 건도 마무리할 수 있어요.</p>
            ) : (
              <div className="space-y-2">
                {drafts.map((d) => (
                  <div key={d.draftId} className="flex items-center gap-3 border border-gray-200 rounded-lg p-2">
                    <img src={d.imageUrl.replace('/image/upload/', '/image/upload/w_160,h_160,c_fill,f_auto/')} alt="" className="w-14 h-14 rounded-md object-cover bg-gray-100" />
                    <button onClick={() => resumeDraft(d.draftId)} disabled={!!busy} className="flex-1 text-left min-w-0">
                      <div className="font-medium text-gray-900 truncate">{d.scanSummary?.store || '가게 미확인'} {d.scanSummary?.total != null && <span className="text-gray-600">· {formatWon(d.scanSummary.total)}</span>}</div>
                      <div className="text-xs text-gray-500 truncate">{d.payerName} 결제 · {d.uploadedByName} 업로드{d.hasWork ? ' · 작성 중' : ''}</div>
                    </button>
                    <button onClick={() => discard(d)} className="p-2 text-gray-400 hover:text-red-500" aria-label="버리기"><Trash2 className="w-5 h-5" /></button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // 완료
  if (stage === 'done') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <div className="bg-white rounded-2xl p-6 shadow-sm w-full max-w-sm text-center">
          <div className="w-14 h-14 rounded-full bg-green-100 text-green-600 flex items-center justify-center mx-auto mb-3"><Check className="w-8 h-8" /></div>
          <h2 className="text-xl font-bold text-gray-900 mb-1">접수됐습니다</h2>
          <p className="text-gray-600 mb-1">{result?.weekRange} 정산에 들어갔어요</p>
          {result?.carriedOver && <p className="text-xs text-amber-700 mb-1">사용일의 정산이 마감되어 이번 주 정산에 포함됩니다.</p>}
          <p className={`inline-block text-xs border rounded-full px-2 py-0.5 mb-5 ${TONE[EVIDENCE_LABEL[result?.evidenceLevel || 'none'].tone]}`}>{EVIDENCE_LABEL[result?.evidenceLevel || 'none'].text}</p>
          <div className="space-y-2">
            <button onClick={() => navigate('/settlement')} className="w-full bg-blue-600 text-white rounded-xl py-3 font-bold">정산 보기</button>
            <button onClick={() => { resetForm(); setStage('entry'); loadEntry(); }} className="w-full bg-white border border-gray-300 text-gray-700 rounded-xl py-3 font-medium">하나 더 접수</button>
          </div>
        </div>
      </div>
    );
  }

  const photoBlock = imageUrl && (
    <div className="bg-white rounded-xl p-3 shadow-sm">
      <button onClick={() => setShowPhoto((v) => !v)} className="w-full flex items-center gap-3 text-left">
        <img src={imageUrl.replace('/image/upload/', '/image/upload/w_200,h_200,c_fill,f_auto/')} alt="영수증" className="w-16 h-16 rounded-md object-cover bg-gray-100" />
        <div className="flex-1 min-w-0">
          <div className="font-medium text-gray-900">영수증 사진</div>
          <div className="text-xs text-gray-500">{showPhoto ? '눌러서 접기' : '눌러서 크게 보기 (사진과 비교하며 확인하세요)'}</div>
        </div>
      </button>
      {showPhoto && <img src={imageUrl.replace('/image/upload/', '/image/upload/w_1400,f_auto/')} alt="영수증 크게" className="w-full rounded-lg border border-gray-200 mt-3" />}
    </div>
  );

  const footer = (
    <div className="fixed bottom-0 left-0 right-0 max-w-[600px] mx-auto bg-white border-t border-gray-200 p-3 z-20">
      <div className="max-w-xl mx-auto flex gap-2">
        <button onClick={() => (stepNo === 1 ? (window.confirm('접수를 취소하고 처음으로 돌아갈까요?') && (resetForm(), setStage('entry'), loadEntry())) : goStep(stepNo - 1))} className="px-4 py-3 rounded-xl border border-gray-300 text-gray-700 font-medium flex items-center gap-1">
          <ChevronLeft className="w-5 h-5" />{stepNo === 1 ? '처음' : '이전'}
        </button>
        {stepNo === 1 ? (
          <button onClick={next} disabled={!itemsCheck.ok} className="flex-1 py-3 rounded-xl bg-blue-600 text-white font-bold flex items-center justify-center gap-1 disabled:bg-gray-300">
            다음: 인원 고르기<ChevronRight className="w-5 h-5" />
          </button>
        ) : (
          <button onClick={() => submit(false)} disabled={busy === 'submit' || !itemsCheck.ok || !peopleCheck.ok} className="flex-1 py-3 rounded-xl bg-blue-600 text-white font-bold flex items-center justify-center gap-2 disabled:bg-gray-300">
            {busy === 'submit' ? <Loader2 className="w-5 h-5 animate-spin" /> : <Check className="w-5 h-5" />}접수하기
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-gray-50 pb-28">
      {header('영수증 접수', () => navigate('/settlement'))}
      <div className="p-4 space-y-4 max-w-xl mx-auto">
        {notice && <div className="bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded-lg p-3">{notice}</div>}

        {/* ① 품목 확정 */}
        {stepNo === 1 && (
          <>
            {photoBlock}
            <div className="bg-white rounded-xl p-4 shadow-sm space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm text-gray-600">사용일
                  <input type="date" value={usedDate} max={today} onChange={(e) => setUsedDate(e.target.value)} className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg" />
                </label>
                <label className="block text-sm text-gray-600">사용처
                  <input value={store} onChange={(e) => setStore(e.target.value)} placeholder="가게 이름" className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg" />
                </label>
              </div>
              <div>
                <div className="text-sm text-gray-600 mb-1">영수증 합계 (최종 결제금액)</div>
                {totalEditable ? (
                  <input value={totalStr} inputMode="numeric" onChange={(e) => setTotalStr(e.target.value)} placeholder="예: 35000" className="w-full px-3 py-2 border border-gray-300 rounded-lg text-lg font-bold" />
                ) : (
                  <div className="flex items-center justify-between">
                    <span className="text-2xl font-bold text-gray-900">{formatWon(receiptTotal)}</span>
                    <button onClick={() => setTotalEditable(true)} className="text-sm text-blue-600">합계가 달라요 · 수정</button>
                  </div>
                )}
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-600">기본 인원수
                <input value={defaultCount} inputMode="numeric" onChange={(e) => changeDefaultCount(e.target.value)} className="w-14 px-2 py-1 border border-gray-300 rounded-lg text-center" />명
                <span className="text-xs text-gray-400">모든 품목에 적용 · 품목마다 따로 바꿀 수 있어요</span>
              </label>
            </div>

            <div className="space-y-2">
              <h3 className="font-bold text-gray-900 px-1">품목 <span className="text-sm font-normal text-gray-500">— 사진과 같은지 확인하고 고쳐주세요</span></h3>
              {lines.map((l, i) => (
                <div key={l.id} className="bg-white rounded-xl p-3 shadow-sm">
                  <div className="flex items-center gap-2">
                    <input value={l.name} onChange={(e) => patchLine(l.id, { name: e.target.value })} placeholder={i === 0 ? '품목 (예: 메뉴)' : '품목 (예: 소주)'} className="flex-1 min-w-0 px-3 py-2 border border-gray-300 rounded-lg" />
                    <button onClick={() => flipSign(l)} className="px-2 py-2 text-xs text-gray-500 border border-gray-300 rounded-lg" title="할인이면 마이너스로">±</button>
                    <input value={l.amount} inputMode="numeric" onChange={(e) => patchLine(l.id, { amount: e.target.value })} placeholder="금액" className="w-28 px-3 py-2 border border-gray-300 rounded-lg text-right" />
                    <button onClick={() => removeLine(l.id)} disabled={lines.length === 1} className="p-2 text-gray-400 hover:text-red-500 disabled:opacity-30" aria-label="줄 삭제"><Trash2 className="w-5 h-5" /></button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 mt-2 text-sm text-gray-600">
                    <label className="flex items-center gap-1">인원
                      <input value={l.count} disabled={l.excluded} inputMode="numeric" onChange={(e) => patchLine(l.id, { count: e.target.value })} className="w-14 px-2 py-1 border border-gray-300 rounded-lg text-center disabled:bg-gray-100" />명
                    </label>
                    {!l.excluded && parseCount(l.count) >= 1 && Number.isInteger(parseAmount(l.amount)) && <span className="text-xs text-blue-600">1인 {formatWon(Math.ceil(parseAmount(l.amount) / parseCount(l.count)))}</span>}
                    <button onClick={() => patchLine(l.id, { excluded: !l.excluded })} className={`text-xs px-2 py-1 rounded-lg border ${l.excluded ? 'bg-gray-700 text-white border-gray-700' : 'border-gray-300 text-gray-600'}`}>{l.excluded ? '정산 제외됨' : '정산 제외'}</button>
                    <span className="text-xs text-gray-400">{l.origin === 'scan' ? '사진에서 읽음' : '직접 입력'}</span>
                    {l.quantity > 1 && l.unitPrice != null && <span className="text-xs text-gray-500">· {l.quantity} × {formatWon(l.unitPrice)}</span>}
                    {l.highlighted && <span className="text-xs px-1.5 rounded bg-yellow-100 text-yellow-800">형광펜 표시</span>}
                  </div>
                </div>
              ))}
              <button onClick={() => addLine(itemsCheck.remaining > 0 ? itemsCheck.remaining : null)} className="w-full py-3 rounded-xl border-2 border-dashed border-blue-300 text-blue-600 font-medium flex items-center justify-center gap-1">
                <Plus className="w-5 h-5" />{itemsCheck.remaining > 0 ? `남은 ${formatWon(itemsCheck.remaining)} 줄 추가` : '줄 추가'}
              </button>
              {lines.length === 1 && (
                <p className="text-xs text-gray-500 px-1">일부만 다른 사람과 나눌 항목이 있나요? (예: 소주) → 금액을 줄이고 줄을 추가해 나눠 적으세요. 합계만 같으면 됩니다.</p>
              )}
            </div>

            {hasHighlight && (
              <div className="bg-yellow-50 border border-yellow-200 rounded-xl p-3">
                <p className="text-sm text-yellow-900 mb-2">사진에 형광펜으로 표시된 줄이 {lines.filter((l) => l.highlighted).length}개 있어요. 어떻게 할까요?</p>
                <div className="flex flex-wrap gap-2">
                  <Chip onClick={() => markHighlight('only')}>표시된 줄만 정산</Chip>
                  <Chip onClick={() => markHighlight('except')}>표시된 줄은 제외</Chip>
                  <Chip onClick={() => markHighlight('all')}>전부 정산</Chip>
                </div>
              </div>
            )}

            <div className={`rounded-xl p-3 text-sm font-medium border ${itemsCheck.ok ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'}`}>
              줄 합계 {formatWon(itemsCheck.sum)} / 영수증 합계 {Number.isInteger(receiptTotal) ? formatWon(receiptTotal) : '-'} {itemsCheck.ok ? '✔ 일치' : `· ${itemsCheck.reason}`}
            </div>

            {draftId && (
              <button onClick={leaveForLater} className="w-full py-3 rounded-xl border border-gray-300 bg-white text-gray-600 text-sm">
                나중에 마무리하기 — 사진만 올려두고 나가기 (다른 멤버가 이어서 할 수 있어요)
              </button>
            )}
          </>
        )}

        {/* ② 품목별 인원 고르기 → 제출 */}
        {stepNo === 2 && (
          <>
            <div className="text-sm text-gray-600 px-1">품목마다 누가 나눠 내는지 골라주세요. 첫 품목에 다 넣고, 다음 품목부터는 <b>위와 같음</b>을 누른 뒤 빠진 사람만 빼면 돼요.</div>
            {lines.map((l, i) => {
              const n = parseAmount(l.amount);
              const need = parseCount(l.count);
              const per = l.splitAmong.length ? Math.ceil(n / l.splitAmong.length) : 0;
              const prev = lines.slice(0, i).reverse().find((x) => !x.excluded && x.splitAmong.length);
              const diff = need - l.splitAmong.length;
              return (
                <div key={l.id} className={`bg-white rounded-xl p-4 shadow-sm ${l.excluded ? 'opacity-60' : ''}`}>
                  <div className="flex items-start justify-between gap-2 mb-2">
                    <div className="min-w-0">
                      <div className="font-bold text-gray-900 truncate">{l.name}</div>
                      <div className="text-sm text-gray-600">{formatWon(n)}{!l.excluded && l.splitAmong.length > 0 && <span className="text-blue-600"> · {l.splitAmong.length}명 · 1인 {formatWon(per)}</span>}</div>
                    </div>
                    {l.excluded ? <span className="text-xs text-gray-500">정산 제외</span> : (
                      <div className="flex gap-1 flex-shrink-0">
                        {prev && <button onClick={() => setPeople(l.id, [...prev.splitAmong])} className="text-xs px-2 py-1 rounded-lg border border-blue-300 text-blue-600">위와 같음</button>}
                        {!l.splitAmong.length && need >= 1 && <button onClick={() => setPeople(l.id, orderedMembers.slice(0, need).map((m) => m.userId))} className="text-xs px-2 py-1 rounded-lg border border-gray-300 text-gray-600">최근 방문 {need}명</button>}
                      </div>
                    )}
                  </div>
                  {!l.excluded && (
                    <>
                      <PersonPicker members={orderedMembers} selected={l.splitAmong} nameOf={nameOf} lastVisit={lastVisit} onAdd={(id) => addPerson(l.id, id)} onRemove={(id) => removePerson(l.id, id)} />
                      {diff > 0 && <p className="text-xs text-red-600 mt-1">{need}명으로 정했어요 · {diff}명 더 골라주세요</p>}
                    </>
                  )}
                </div>
              );
            })}
            {!peopleCheck.ok && <div className="rounded-xl p-3 text-sm bg-red-50 border border-red-200 text-red-700">{peopleCheck.reason}</div>}

            <div className="bg-white rounded-xl p-4 shadow-sm space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-bold text-gray-900 truncate">{store || '사용처 없음'}</div>
                  <div className="text-sm text-gray-500">{usedDate} · 영수증 {formatWon(receiptTotal)}</div>
                </div>
                <span className={`text-xs border rounded-full px-2 py-1 whitespace-nowrap ${TONE[EVIDENCE_LABEL[evidence].tone]}`}>{EVIDENCE_LABEL[evidence].text}</span>
              </div>
              <label className="block text-sm text-gray-600">결제한 사람
                <select value={paidBy} onChange={(e) => setPaidBy(e.target.value)} className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg bg-white">
                  {orderedMembers.map((m) => <option key={m.userId} value={m.userId}>{m.userId === me ? `나 (${m.displayName})` : m.displayName}</option>)}
                </select>
              </label>
              {paidBy !== me && <p className="text-xs text-blue-600">{nameOf(paidBy)}님 대신 내가 접수합니다.</p>}
              <label className="block text-sm text-gray-600">메모 (선택)
                <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="예: 저녁 회식" className="mt-1 w-full px-3 py-2 border border-gray-300 rounded-lg" />
              </label>
            </div>

            {peopleCheck.ok && (
              <div className="bg-white rounded-xl p-4 shadow-sm">
                <h3 className="font-bold text-gray-900 mb-2">사람별 부담액</h3>
                <div className="space-y-1">
                  {Object.entries(shares.perPerson).sort((a, b) => b[1] - a[1]).map(([id, amt]) => (
                    <div key={id} className="flex justify-between text-sm"><span className="text-gray-700">{nameOf(id)}</span><span className="font-medium text-gray-900">{formatWon(amt)}</span></div>
                  ))}
                </div>
                <div className="flex justify-between text-sm border-t border-gray-100 mt-2 pt-2">
                  <span className="text-gray-600">정산 금액 {shares.includedTotal !== receiptTotal && <span className="text-xs text-gray-400">(영수증 {formatWon(receiptTotal)} 중)</span>}</span>
                  <span className="font-bold text-gray-900">{formatWon(shares.includedTotal)}</span>
                </div>
                {shares.roundedTotal !== shares.includedTotal && <p className="text-xs text-gray-500 mt-1">1인당 금액은 원 단위로 올림해서 합이 {formatWon(shares.roundedTotal - shares.includedTotal)} 더 많을 수 있어요.</p>}
              </div>
            )}
          </>
        )}
      </div>
      {footer}
    </div>
  );
};

export default ReceiptScanPage;
