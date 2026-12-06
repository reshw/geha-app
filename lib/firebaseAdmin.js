// lib/firebaseAdmin.js
// firebase-admin 초기화 (api/settlement-auto-close.js 와 같은 환경변수·방식).
// 새 API 함수가 공유한다. 이미 초기화돼 있으면 재사용한다.

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

let db = null;
let initError = null;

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

  const adminApp = getApps()[0] || initializeApp({ credential: cert(serviceAccount) });
  db = getFirestore(adminApp);
} catch (error) {
  initError = error;
  console.error('❌ Firebase Admin 초기화 실패:', error.message);
}

/** @returns {import('firebase-admin/firestore').Firestore | null} */
export const getAdminDb = () => db;
export const getAdminInitError = () => initError;
