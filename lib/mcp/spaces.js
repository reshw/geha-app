// 사용자·스페이스·멤버 조회와 권한 판단 (앱의 authService / permissions 와 같은 규칙)
import { getDb } from './db.js';

export class ToolError extends Error {
  // 사용자(AI)에게 그대로 보여줘도 되는 오류
  constructor(message) {
    super(message);
    this.name = 'ToolError';
  }
}

const MEMBER_TYPES = ['manager', 'vice-manager', 'shareholder'];
export const USER_TYPE_LABELS = {
  manager: '매니저',
  'vice-manager': '부매니저',
  shareholder: '주주',
  guest: '게스트',
};

export async function getUser(userId) {
  const snap = await getDb().doc(`users/${String(userId)}`).get();
  return snap.exists ? { id: snap.id, ...snap.data() } : null;
}

// 재정(공금) 접근 권한 — src/utils/permissions.js canAccessFinance 와 같음
export const canAccessFinance = (userType, financePermission) => {
  switch (financePermission) {
    case 'manager_only':
      return userType === 'manager';
    case 'vice_manager_up':
      return userType === 'manager' || userType === 'vice-manager';
    case 'all_members':
      return true;
    default:
      return userType === 'manager';
  }
};

export async function getMySpaces(userId) {
  const db = getDb();
  const accessSnap = await db.collection(`users/${String(userId)}/spaceAccess`).get();
  const spaces = await Promise.all(accessSnap.docs.map(async (d) => {
    const access = d.data() || {};
    const spaceSnap = await db.doc(`spaces/${d.id}`).get();
    if (!spaceSnap.exists) return null;
    const space = spaceSnap.data() || {};
    const userType = access.userType || 'guest';
    const financePermission = space.financePermission || 'vice_manager_up';
    return {
      spaceId: d.id,
      name: space.name || d.id,
      userType,
      userTypeLabel: USER_TYPE_LABELS[userType] || userType,
      canUseFinance: canAccessFinance(userType, financePermission),
      currency: space.currency || 'KRW',
      order: access.order ?? 0,
    };
  }));
  return spaces.filter(Boolean).sort((a, b) => a.order - b.order);
}

// space_id 를 안 주면: 스페이스가 하나뿐일 때만 그걸 쓴다
export async function resolveSpace(userId, spaceId) {
  const spaces = await getMySpaces(userId);
  if (spaces.length === 0) throw new ToolError('가입된 스페이스가 없습니다. 앱에서 먼저 스페이스에 가입해주세요.');

  if (!spaceId) {
    if (spaces.length === 1) return spaces[0];
    throw new ToolError(`스페이스가 여러 개입니다. space_id 를 지정해주세요: ${spaces.map(s => `${s.name}(${s.spaceId})`).join(', ')}`);
  }

  const found = spaces.find(s => s.spaceId === spaceId || s.name === spaceId);
  if (!found) throw new ToolError(`가입하지 않은 스페이스입니다: ${spaceId}`);
  return found;
}

export async function getMembers(spaceId) {
  const db = getDb();
  const snap = await db.collection(`spaces/${spaceId}/assignedUsers`).get();
  const members = await Promise.all(snap.docs.map(async (d) => {
    const data = d.data() || {};
    const userSnap = await db.doc(`users/${d.id}`).get();
    const profile = userSnap.exists ? userSnap.data() : {};
    const userType = data.userType || 'guest';
    return {
      userId: d.id,
      displayName: profile.displayName || data.displayName || '이름 없음',
      userType,
      userTypeLabel: USER_TYPE_LABELS[userType] || userType,
      isMember: MEMBER_TYPES.includes(userType),
    };
  }));
  return members.sort((a, b) => a.displayName.localeCompare(b.displayName, 'ko'));
}

// "userId" 또는 "정확한 이름" → userId. 이름이 겹치면 오류로 후보를 보여준다.
export function resolveMemberRef(members, ref, label = '멤버') {
  const key = String(ref ?? '').trim();
  if (!key) throw new ToolError(`${label}가 비어 있습니다.`);

  const byId = members.find(m => m.userId === key);
  if (byId) return byId;

  const byName = members.filter(m => m.displayName === key);
  if (byName.length === 1) return byName[0];
  if (byName.length > 1) {
    throw new ToolError(`"${key}" 이름이 ${byName.length}명입니다. userId 로 지정해주세요: ${byName.map(m => `${m.displayName}(${m.userId}, ${m.userTypeLabel})`).join(', ')}`);
  }

  const similar = members.filter(m => m.displayName.includes(key) || key.includes(m.displayName));
  throw new ToolError(`스페이스 멤버 중 "${key}"을(를) 찾지 못했습니다.${similar.length ? ` 비슷한 이름: ${similar.map(m => `${m.displayName}(${m.userId})`).join(', ')}` : ' list_members 로 이름을 확인해주세요.'}`);
}

export function resolveMemberRefs(members, refs, label) {
  const ids = [];
  for (const ref of refs || []) {
    const m = resolveMemberRef(members, ref, label);
    if (!ids.includes(m.userId)) ids.push(m.userId);
  }
  return ids;
}
