import {
  doc, writeBatch, Timestamp,
  collection, getDocs, getDoc
} from 'firebase/firestore';
import { db } from '../config/firebase';
import reservationService from './reservationService';

// 앱은 성별을 'male' / 'female' 로 저장한다
const toGender = (g) => (g === 'M' ? 'male' : g === 'F' ? 'female' : g);

const DEMO_SPACE_ID = 'DEMO01';
const DEMO_SPACE_NAME = '데모 라운지';

const DEMO_USERS = [
  { id: 't000000001', displayName: '김민준', gender: 'M', userType: 'manager' },
  { id: 't000000002', displayName: '이서연', gender: 'F', userType: 'vice-manager' },
  { id: 't000000003', displayName: '박지호', gender: 'M', userType: 'shareholder' },
  { id: 't000000004', displayName: '최수아', gender: 'F', userType: 'shareholder' },
  { id: 't000000005', displayName: '정도윤', gender: 'M', userType: 'shareholder' },
  { id: 't000000006', displayName: '강하은', gender: 'F', userType: 'shareholder' },
  { id: 't000000007', displayName: '윤준혁', gender: 'M', userType: 'shareholder' },
  { id: 't000000008', displayName: '임나연', gender: 'F', userType: 'guest' },
  { id: 't000000009', displayName: '오시우', gender: 'M', userType: 'guest' },
  { id: 't000000010', displayName: '한지아', gender: 'F', userType: 'guest' },
];

// baseDate: 기준 연월 (Date 객체, 해당 월의 주말들에 예약 생성)
function buildReservations(baseDate) {
  const y = baseDate.getFullYear();
  const m = baseDate.getMonth();

  const d = (day, hour) => new Date(y, m, day, hour, 0, 0);

  const mkId = (date, suffix) => {
    const yy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    return `${yy}${mm}${dd}_${suffix}`;
  };

  // 해당 월의 금~일 주말 목록 수집 (최대 5주)
  const weekends = [];
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const dow = new Date(y, m, day).getDay(); // 0=일, 5=금, 6=토
    if (dow === 5) weekends.push(day); // 금요일만 수집
  }

  // 패턴: 주말별 예약 시나리오
  const patterns = [
    (fri) => [
      { id: mkId(d(fri,15),'120000_0001'), userId:'t000000001', name:'김민준',  type:'manager',      gender:'M', checkIn:d(fri,15),   checkOut:d(fri+2,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,15),'120000_0002'), userId:'t000000003', name:'박지호',  type:'shareholder',  gender:'M', checkIn:d(fri+1,15), checkOut:d(fri+2,11), nights:1, memo:'' },
      { id: mkId(d(fri+1,10),'130000_0003'), userId:'t000000008', name:'임나연',  type:'guest',        gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+1,22), nights:0, memo:'박지호 초대' },
    ],
    (fri) => [
      { id: mkId(d(fri,15),'120000_0004'), userId:'t000000005', name:'정도윤',  type:'shareholder',  gender:'M', checkIn:d(fri,15),   checkOut:d(fri+2,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,10),'100000_0005'), userId:'t000000006', name:'강하은',  type:'shareholder',  gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+2,11), nights:1, memo:'' },
      { id: mkId(d(fri+1,10),'110000_0006'), userId:'t000000004', name:'최수아',  type:'shareholder',  gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+1,22), nights:0, memo:'' },
      { id: mkId(d(fri+1,10),'120000_0007'), userId:'t000000009', name:'오시우',  type:'guest',        gender:'M', checkIn:d(fri+1,10), checkOut:d(fri+1,21), nights:0, memo:'정도윤 초대' },
    ],
    (fri) => [
      { id: mkId(d(fri,15),'120000_0008'), userId:'t000000001', name:'김민준',  type:'manager',      gender:'M', checkIn:d(fri,15),   checkOut:d(fri+3,11), nights:3, memo:'' },
      { id: mkId(d(fri,15),'140000_0009'), userId:'t000000002', name:'이서연',  type:'vice-manager', gender:'F', checkIn:d(fri,15),   checkOut:d(fri+2,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,15),'100000_0010'), userId:'t000000007', name:'윤준혁',  type:'shareholder',  gender:'M', checkIn:d(fri+1,15), checkOut:d(fri+3,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,10),'110000_0011'), userId:'t000000003', name:'박지호',  type:'shareholder',  gender:'M', checkIn:d(fri+1,10), checkOut:d(fri+1,21), nights:0, memo:'' },
      { id: mkId(d(fri+1,10),'120000_0012'), userId:'t000000010', name:'한지아',  type:'guest',        gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+1,21), nights:0, memo:'이서연 초대' },
    ],
    (fri) => [
      { id: mkId(d(fri,15),'120000_0013'), userId:'t000000004', name:'최수아',  type:'shareholder',  gender:'F', checkIn:d(fri,15),   checkOut:d(fri+2,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,10),'100000_0014'), userId:'t000000005', name:'정도윤',  type:'shareholder',  gender:'M', checkIn:d(fri+1,10), checkOut:d(fri+1,21), nights:0, memo:'' },
      { id: mkId(d(fri+1,10),'110000_0015'), userId:'t000000006', name:'강하은',  type:'shareholder',  gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+2,11), nights:1, memo:'' },
      { id: mkId(d(fri+1,10),'120000_0016'), userId:'t000000008', name:'임나연',  type:'guest',        gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+1,22), nights:0, memo:'최수아 초대' },
    ],
    (fri) => [
      { id: mkId(d(fri,15),'120000_0017'), userId:'t000000007', name:'윤준혁',  type:'shareholder',  gender:'M', checkIn:d(fri,15),   checkOut:d(fri+2,11), nights:2, memo:'' },
      { id: mkId(d(fri+1,10),'100000_0018'), userId:'t000000002', name:'이서연',  type:'vice-manager', gender:'F', checkIn:d(fri+1,10), checkOut:d(fri+1,21), nights:0, memo:'' },
    ],
  ];

  const reservations = [];
  weekends.slice(0, 5).forEach((fri, idx) => {
    // 날짜가 해당 월을 넘어도 그냥 생성 (자연스럽게 다음 달 걸침)
    const pattern = patterns[idx % patterns.length];
    reservations.push(...pattern(fri));
  });

  return reservations;
}

export async function checkSuperAdmin(userId) {
  try {
    const snap = await getDoc(doc(db, 'admins', userId));
    return snap.exists() && snap.data().role === 'superadmin';
  } catch {
    return false;
  }
}

export async function generateDemoData(spaceId = DEMO_SPACE_ID, baseDate = new Date()) {
  const now = Timestamp.now();

  // Batch 1: users + spaceAccess + assignedUsers
  const batch1 = writeBatch(db);

  DEMO_USERS.forEach((user, idx) => {
    batch1.set(doc(db, 'users', user.id), {
      id: user.id,
      displayName: user.displayName,
      displayTag: String(idx + 1).padStart(4, '0'),
      realName: user.displayName,
      gender: toGender(user.gender),
      provider: 'demo',
      createdAt: now,
    });

    batch1.set(doc(db, `users/${user.id}/spaceAccess`, spaceId), {
      joinedAt: now,
      order: idx,
      spaceName: DEMO_SPACE_NAME,
      status: 'active',
      updatedAt: now,
      userType: user.userType,
    });

    batch1.set(doc(db, `spaces/${spaceId}/assignedUsers`, user.id), {
      displayName: user.displayName,
      joinedAt: now,
      status: 'active',
      userType: user.userType,
    });
  });

  await batch1.commit();

  // Batch 2: reservations
  const batch2 = writeBatch(db);
  const reservations = buildReservations(baseDate).map(r => ({ ...r, gender: toGender(r.gender) }));

  // 같은 ID 예약이 이미 있으면 덮어쓰므로, 그 예약의 dailyStats 카운트를 먼저 빼둔다
  const existing = await Promise.all(
    reservations.map(r => getDoc(doc(db, `spaces/${spaceId}/reserves`, r.id)))
  );

  reservations.forEach(({ id, checkIn, checkOut, ...rest }) => {
    batch2.set(doc(db, `spaces/${spaceId}/reserves`, id), {
      ...rest,
      checkIn: Timestamp.fromDate(checkIn),
      checkOut: Timestamp.fromDate(checkOut),
      isDayTrip: rest.nights === 0,
      status: 'active',
      hostDisplayName: '',
      hostId: '',
      phone: '',
      createdAt: now,
      updatedAt: now,
    });
  });

  await batch2.commit();

  // dailyStats(달력 인원 집계) 반영
  for (const snap of existing) {
    const old = snap.exists() ? snap.data() : null;
    if (old && old.status !== 'canceled') {
      await reservationService.updateDailyStats(
        spaceId, old.checkIn.toDate(), old.checkOut.toDate(),
        { userId: old.userId, gender: old.gender, type: old.type }, -1
      );
    }
  }
  for (const r of reservations) {
    await reservationService.updateDailyStats(
      spaceId, r.checkIn, r.checkOut,
      { userId: r.userId, gender: r.gender, type: r.type }, +1
    );
  }

  return { users: DEMO_USERS.length, reservations: reservations.length };
}

export async function clearDemoData(spaceId = DEMO_SPACE_ID) {
  const demoUserIds = new Set(DEMO_USERS.map(u => u.id));

  // reserves에서 데모 유저 예약만 삭제 (dailyStats 카운트도 함께 차감)
  const reservesSnap = await getDocs(collection(db, `spaces/${spaceId}/reserves`));
  const batch1 = writeBatch(db);
  const removed = [];
  reservesSnap.forEach(snap => {
    const data = snap.data();
    if (demoUserIds.has(data.userId)) {
      batch1.delete(snap.ref);
      if (data.status !== 'canceled') removed.push(data);
    }
  });
  await batch1.commit();

  for (const r of removed) {
    await reservationService.updateDailyStats(
      spaceId, r.checkIn.toDate(), r.checkOut.toDate(),
      { userId: r.userId, gender: r.gender, type: r.type }, -1
    );
  }

  // assignedUsers + spaceAccess + 데모 유저 문서 삭제
  const batch2 = writeBatch(db);
  DEMO_USERS.forEach(user => {
    batch2.delete(doc(db, `spaces/${spaceId}/assignedUsers`, user.id));
    batch2.delete(doc(db, `users/${user.id}/spaceAccess`, spaceId));
    batch2.delete(doc(db, 'users', user.id));
  });
  await batch2.commit();
}
