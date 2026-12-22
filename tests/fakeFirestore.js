// 테스트용 메모리 Firestore. 게스트 연결 코드가 쓰는 만큼만 흉내 낸다.
// 트랜잭션은 한 번에 하나씩 돌리고, 실제처럼 '쓰기 뒤 읽기'를 막고, 오류가 나면 아무것도 저장하지 않는다.
import crypto from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';

const incrementBy = (v) => (v instanceof FieldValue && 'operand' in v ? v.operand : null);
const comparable = (v) => (typeof v?.toMillis === 'function' ? v.toMillis() : v);

export function createFakeDb(seed = {}) {
  const store = new Map(Object.entries(seed));

  const apply = (path, data, { merge = false, mustExist = false } = {}) => {
    if (mustExist && !store.has(path)) throw new Error(`NOT_FOUND ${path}`);
    const base = merge || mustExist ? { ...store.get(path) } : {};
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) throw new Error(`undefined 저장 불가: ${path}.${k}`);
      const inc = incrementBy(v);
      base[k] = inc === null ? v : (base[k] || 0) + inc;
    }
    store.set(path, base);
  };
  const snap = (ref) => {
    const data = store.get(ref.path);
    return { id: ref.id, ref, exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
  };
  const doc = (path) => {
    if (path.split('/').length % 2) throw new Error(`문서 경로 아님: ${path}`);
    const ref = {
      path,
      id: path.split('/').pop(),
      get: async () => snap(ref),
      set: async (d, o) => apply(path, d, o),
      update: async (d) => apply(path, d, { mustExist: true }),
      collection: (name) => collection(`${path}/${name}`),
    };
    return ref;
  };
  const collection = (path, filters = [], max = Infinity) => ({
    where: (field, op, value) => collection(path, [...filters, [field, op, value]], max),
    limit: (n) => collection(path, filters, n),
    doc: (id = crypto.randomUUID()) => doc(`${path}/${id}`),
    get: async () => {
      const depth = path.split('/').length + 1;
      const docs = [...store.keys()]
        .filter((k) => k.startsWith(`${path}/`) && k.split('/').length === depth)
        .map((k) => snap(doc(k)))
        .filter((d) => filters.every(([f, op, v]) => {
          const a = comparable(d.data()[f]);
          if (a === undefined) return false;
          return op === '==' ? a === comparable(v) : a >= comparable(v);
        }))
        .slice(0, max);
      return { docs, empty: !docs.length };
    },
  });

  let queue = Promise.resolve();
  const runTransaction = (fn) => {
    const run = queue.then(async () => {
      const writes = [];
      const tx = {
        get: (r) => { if (writes.length) throw new Error('트랜잭션: 쓰기 뒤 읽기'); return r.get(); },
        set: (r, d, o) => { writes.push([r.path, d, o]); },
        update: (r, d) => { writes.push([r.path, d, { mustExist: true }]); },
      };
      const out = await fn(tx);
      const before = new Map(store);
      try {
        for (const w of writes) apply(...w);
      } catch (e) {
        store.clear();
        for (const [k, v] of before) store.set(k, v);
        throw e;
      }
      return out;
    });
    queue = run.catch(() => {});
    return run;
  };

  return { doc, collection, runTransaction, store };
}
