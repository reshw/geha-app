// MCP 서버용 Firestore(Admin SDK) 접근
// 테스트에서는 globalThis.__LOUNGE_TEST_DB__ 에 가짜 DB 를 넣어 Firestore 없이 돌린다.
import { initializeApp, cert, getApps } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';

let db = null;

export function getDb() {
  if (globalThis.__LOUNGE_TEST_DB__) return globalThis.__LOUNGE_TEST_DB__;
  if (db) return db;

  const app = getApps()[0] || initializeApp({
    credential: cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n'),
    }),
  });
  db = getFirestore(app);
  return db;
}

export { Timestamp };

// Firestore Timestamp / Date / 문자열 → Date
export const toDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};
