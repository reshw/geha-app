// api/settlement-auto-close.js
// 정산 자동 마감 함수
//
// GitHub Actions(.github/workflows/scheduled-jobs.yml)가 약 1시간 간격으로 호출한다.
// GitHub 스케줄은 수십 분씩 늦거나 아예 건너뛰기도 하므로, "지금이 마감 시각인가?"를
// 비교하지 않고 "가장 최근 마감 예정 시각을 아직 처리하지 않았는가?"로 판단한다.
// 그래서 호출이 늦거나 몇 번 빠져도 다음 호출에서 따라잡는다.
//
// - 모든 시각 계산은 한국시간(KST, UTC+9) 기준. 서버 타임존과 무관하게 동작한다.
// - 주차 ID 는 앱(src/services/settlementService.js)과 같은 ISO 8601 방식.
// - 마감 대상: 아래 주차와 그 이전의 미마감(active) 주차 전부 (getTargetWeekId).
//   매주 월 18:00 → 지난주까지 / 매주 일 22:00 → 이번 주까지 / 매달·매년 → 마감일이 속한 주의 지난주까지
// - 설정을 저장(updatedAt)하기 전에 지나간 마감 시각은 처리하지 않는다.
// - 마감은 "그때까지 접수된 영수증을 확정"하는 것일 뿐 제출을 막지 않는다. 마감된 주차를 귀속일로
//   소급 제출하면 앱(submitReceipt)이 열려 있는 주차로 넘겨 받는다. 수동 마감과 같은 status 만 바꾼다.
//
// 쿼리 파라미터
// - dryRun=1 : Firestore 에 쓰지 않고 무엇을 마감할지만 응답한다.

import { withNetlifyEvent } from '../lib/withNetlifyEvent.js';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

let db;

try {
  const serviceAccount = {
    type: 'service_account',
    project_id: process.env.FIREBASE_PROJECT_ID,
    private_key_id: process.env.FIREBASE_PRIVATE_KEY_ID,
    private_key: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    client_email: process.env.FIREBASE_CLIENT_EMAIL,
    client_id: process.env.FIREBASE_CLIENT_ID,
    auth_uri: 'https://accounts.google.com/o/oauth2/auth',
    token_uri: 'https://oauth2.googleapis.com/token',
    auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
    client_x509_cert_url: `https://www.googleapis.com/robot/v1/metadata/x509/${encodeURIComponent(process.env.FIREBASE_CLIENT_EMAIL)}`,
    universe_domain: 'googleapis.com'
  };

  const adminApp = initializeApp({ credential: cert(serviceAccount) });
  db = getFirestore(adminApp);
} catch (error) {
  console.error('❌ Firebase Admin 초기화 실패:', error.message);
}

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_ID_PATTERN = /^\d{4}-W\d{2}$/;

// "KST 벽시계" Date: UTC getter(getUTCHours 등)로 읽으면 한국시간 값이 나오는 Date.
const toKstWall = (instant) => new Date(instant.getTime() + KST_OFFSET_MS);
const fromKstWall = (wall) => new Date(wall.getTime() - KST_OFFSET_MS);

const daysInMonth = (year, monthIndex) => new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

const toDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * ISO 8601 주차 ID (YYYY-Wxx). 입력 시각의 한국 날짜 기준.
 * 앱의 getWeekId 와 같은 규칙.
 */
export const getKstWeekId = (instant) => {
  const wall = toKstWall(instant);
  const d = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) + 3); // 그 주의 목요일

  const year = d.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);

  const week = 1 + Math.round((d - firstThursday) / (7 * DAY_MS));
  return `${year}-W${String(week).padStart(2, '0')}`;
};

/**
 * now 이전(같거나 이전)의 가장 최근 마감 예정 시각(실제 시각, Date)을 구한다.
 * 해당 월에 없는 날짜(예: 31일, 2월 29일)는 그 달의 마지막 날로 맞춘다.
 * 설정이 잘못됐으면 null.
 */
export const getLatestScheduledTime = (settings, now = new Date()) => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(settings?.time || '');
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return null;

  const wallNow = toKstWall(now);
  const y = wallNow.getUTCFullYear();
  const m = wallNow.getUTCMonth();
  const d = wallNow.getUTCDate();
  const at = (year, monthIndex, day) =>
    new Date(Date.UTC(year, monthIndex, Math.min(day, daysInMonth(year, monthIndex)), hour, minute));

  let wall;
  if (settings.frequency === 'weekly') {
    const weeklyDay = Number(settings.weeklyDay);
    if (!(weeklyDay >= 0 && weeklyDay <= 6)) return null;
    const back = (wallNow.getUTCDay() - weeklyDay + 7) % 7;
    wall = new Date(Date.UTC(y, m, d - back, hour, minute));
    if (wall > wallNow) wall = new Date(wall.getTime() - 7 * DAY_MS);
  } else if (settings.frequency === 'monthly') {
    const day = Number(settings.monthlyDay);
    if (!(day >= 1 && day <= 31)) return null;
    wall = at(y, m, day);
    if (wall > wallNow) wall = at(m === 0 ? y - 1 : y, (m + 11) % 12, day);
  } else if (settings.frequency === 'yearly') {
    const monthIndex = Number(settings.yearlyMonth) - 1;
    const day = Number(settings.yearlyDay);
    if (!(monthIndex >= 0 && monthIndex <= 11 && day >= 1 && day <= 31)) return null;
    wall = at(y, monthIndex, day);
    if (wall > wallNow) wall = at(y - 1, monthIndex, day);
  } else {
    return null;
  }

  return fromKstWall(wall);
};

/**
 * 마감 예정 시각에 닫을 마지막 주차 ID.
 * - 매주: "마감 시각 하루 전"이 속한 주차 (월 18:00 → 지난주, 일 22:00 → 이번 주)
 * - 매달·매년: 마감일이 속한 주의 직전 주차 (월말·연말을 걸친 주를 중간에 닫지 않도록)
 */
export const getTargetWeekId = (settings, scheduledAt) => {
  const back = settings.frequency === 'weekly' ? DAY_MS : 7 * DAY_MS;
  return getKstWeekId(new Date(scheduledAt.getTime() - back));
};

const describeSchedule = (s) => {
  const days = ['일', '월', '화', '수', '목', '금', '토'];
  if (s.frequency === 'weekly') return `매주 ${days[s.weeklyDay] ?? s.weeklyDay} ${s.time}`;
  if (s.frequency === 'monthly') return `매달 ${s.monthlyDay}일 ${s.time}`;
  if (s.frequency === 'yearly') return `매년 ${s.yearlyMonth}/${s.yearlyDay} ${s.time}`;
  return `${s.frequency} ${s.time}`;
};

const processSpace = async (spaceDoc, now, dryRun) => {
  const spaceId = spaceDoc.id;
  const spaceName = spaceDoc.data().name || spaceId;
  const base = { spaceId, spaceName };

  const settingsRef = db.collection('spaces').doc(spaceId).collection('settings').doc('settlement');
  const settingsDoc = await settingsRef.get();

  if (!settingsDoc.exists) return { ...base, status: 'no_settings' };

  const settings = settingsDoc.data();
  if (!settings.enabled) return { ...base, status: 'disabled' };

  const scheduledAt = getLatestScheduledTime(settings, now);
  if (!scheduledAt) {
    return { ...base, status: 'error', message: `정산 자동화 설정 값이 올바르지 않음: ${JSON.stringify(settings)}` };
  }

  const schedule = describeSchedule(settings);
  const info = { ...base, schedule, scheduledAt: scheduledAt.toISOString() };

  const lastScheduledFor = toDate(settings.lastAutoCloseScheduledFor);
  if (lastScheduledFor && lastScheduledFor >= scheduledAt) {
    return { ...info, status: 'already_done' };
  }

  // 설정 저장 전에 지나간 마감 시각은 소급하지 않는다.
  const updatedAt = toDate(settings.updatedAt);
  if (updatedAt && updatedAt > scheduledAt) {
    return { ...info, status: 'before_enabled' };
  }

  const targetWeekId = getTargetWeekId(settings, scheduledAt);

  const activeSnap = await db
    .collection('spaces').doc(spaceId).collection('settlement')
    .where('status', '==', 'active')
    .get();

  const targets = activeSnap.docs
    .filter((doc) => WEEK_ID_PATTERN.test(doc.id) && doc.id <= targetWeekId)
    .sort((a, b) => a.id.localeCompare(b.id));

  const weekIds = targets.map((doc) => doc.id);

  if (dryRun) {
    return { ...info, status: 'dry_run', targetWeekId, weekIds };
  }

  const batch = db.batch();
  for (const doc of targets) {
    batch.update(doc.ref, {
      status: 'settled',
      settledAt: Timestamp.now(),
      autoSettled: true,
      autoSettledScheduledFor: Timestamp.fromDate(scheduledAt),
      settledBySchedule: {
        frequency: settings.frequency,
        weeklyDay: settings.weeklyDay ?? null,
        monthlyDay: settings.monthlyDay ?? null,
        yearlyMonth: settings.yearlyMonth ?? null,
        yearlyDay: settings.yearlyDay ?? null,
        time: settings.time,
      },
    });
  }
  // 같은 마감 시각을 두 번 처리하지 않도록 기록 (마감할 주차가 없어도 남긴다)
  batch.update(settingsRef, {
    lastAutoCloseScheduledFor: Timestamp.fromDate(scheduledAt),
    lastAutoClosedAt: Timestamp.now(),
    lastAutoClosedWeekIds: weekIds,
  });
  await batch.commit();

  return { ...info, status: weekIds.length ? 'settled' : 'nothing_to_close', targetWeekId, weekIds };
};

const handler = async (event = {}) => {
  const query = event.queryStringParameters || {};
  const dryRun = query.dryRun === '1' || query.dryRun === 'true';
  const now = new Date();

  if (!db) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Firebase Admin 초기화 실패' }) };
  }

  console.log(`🤖 정산 자동 마감 체크 (KST ${toKstWall(now).toISOString().replace('Z', '+09:00')})${dryRun ? ' [dryRun]' : ''}`);

  try {
    const spacesSnapshot = await db.collection('spaces').get();
    const results = [];

    for (const spaceDoc of spacesSnapshot.docs) {
      try {
        const result = await processSpace(spaceDoc, now, dryRun);
        if (result.status !== 'no_settings' && result.status !== 'disabled') {
          console.log(`  ${result.spaceName} (${result.spaceId}): ${result.status}`, result.weekIds || '');
        }
        results.push(result);
      } catch (error) {
        console.error(`  ❌ ${spaceDoc.id}:`, error);
        results.push({ spaceId: spaceDoc.id, spaceName: spaceDoc.data().name || spaceDoc.id, status: 'error', message: error.message });
      }
    }

    const count = (status) => results.filter((r) => r.status === status).length;
    const summary = {
      timestamp: now.toISOString(),
      dryRun,
      totalSpaces: results.length,
      settled: count('settled'),
      settledWeeks: results.reduce((n, r) => n + (r.status === 'settled' ? r.weekIds.length : 0), 0),
      nothingToClose: count('nothing_to_close'),
      alreadyDone: count('already_done'),
      beforeEnabled: count('before_enabled'),
      noSettings: count('no_settings'),
      disabled: count('disabled'),
      errors: count('error'),
      // 자동화가 켜진 스페이스만 상세 표시
      results: results.filter((r) => r.status !== 'no_settings' && r.status !== 'disabled'),
    };

    console.log('📊 자동 마감 체크 완료:', JSON.stringify(summary));

    // 오류가 있으면 500 → GitHub Actions 실패로 드러나게 한다
    return { statusCode: summary.errors > 0 ? 500 : 200, body: JSON.stringify(summary) };
  } catch (error) {
    console.error('❌ 자동 마감 실패:', error);
    return { statusCode: 500, body: JSON.stringify({ error: error.message }) };
  }
};

export default withNetlifyEvent(handler, { cron: true });
