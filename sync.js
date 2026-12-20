// Firebase 클라우드 동기화 (구글 로그인 + Firestore + Storage)
// 설정에 Firebase 웹 앱 설정값을 넣었을 때만 불러온다. 없으면 기기 안에만 저장한다.
const V = '10.12.2';
const BASE = `https://www.gstatic.com/firebasejs/${V}/`;

let fb = null, auth = null, store = null, bucket = null;

function load(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src; s.onload = res; s.onerror = () => rej(new Error('불러오기 실패: ' + src));
    document.head.appendChild(s);
  });
}

// "const firebaseConfig = { apiKey: "...", ... };" 형태를 그대로 붙여 넣어도 읽는다
export function parseConfig(text) {
  if (!text || !text.trim()) return null;
  const keys = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'];
  const cfg = {};
  for (const k of keys) {
    const m = text.match(new RegExp(`["']?${k}["']?\\s*:\\s*["']([^"']+)["']`));
    if (m) cfg[k] = m[1];
  }
  if (!cfg.apiKey || !cfg.projectId || !cfg.appId) throw new Error('apiKey, projectId, appId 값을 찾지 못했습니다.');
  return cfg;
}

export async function init(cfg, onUser) {
  if (fb) return;
  for (const f of ['firebase-app-compat.js', 'firebase-auth-compat.js', 'firebase-firestore-compat.js', 'firebase-storage-compat.js']) {
    await load(BASE + f);
  }
  fb = window.firebase;
  fb.initializeApp(cfg);
  auth = fb.auth();
  store = fb.firestore();
  bucket = fb.storage();
  try { await auth.getRedirectResult(); } catch {}
  auth.onAuthStateChanged(u => onUser(u));
}

export const ready = () => !!fb;
export const user = () => auth?.currentUser || null;

export async function signIn() {
  const p = new fb.auth.GoogleAuthProvider();
  try { await auth.signInWithPopup(p); }
  catch (e) {
    if (/popup|operation-not-supported/i.test(e.code || '')) await auth.signInWithRedirect(p);
    else throw e;
  }
}

export const signOut = () => auth.signOut();

const col = () => store.collection('users').doc(auth.currentUser.uid).collection('nights');
const clipRef = id => bucket.ref(`users/${auth.currentUser.uid}/clips/${id}.wav`);

export async function clipUrl(id) { return clipRef(id).getDownloadURL(); }

// 기기와 클라우드를 서로 맞춘다. 더 최근에 고친 쪽이 이긴다.
// db: { all(store), get(store,id), put(store,val), del(store,id) }
export async function syncAll(db, progress = () => {}) {
  if (!user()) throw new Error('로그인이 필요합니다.');
  const remote = new Map();
  (await col().get()).forEach(d => remote.set(d.id, d.data()));
  const local = await db.all('nights');
  let up = 0, down = 0;

  for (const n of local) {
    const r = remote.get(n.id);
    if (r && r.updatedAt >= n.updatedAt) continue;
    if (n.recording) continue;
    progress(`올리는 중: ${++up}`);
    if (n.deleted) {
      for (const c of n.clips || []) { try { await clipRef(c.id).delete(); } catch {} }
    } else {
      for (const c of n.clips || []) {
        if (c.remote) continue;
        const row = await db.get('clips', c.id);
        if (row?.blob) await clipRef(c.id).put(row.blob, { contentType: 'audio/wav' });
        c.remote = true;
      }
    }
    const doc = { ...n };
    doc.buckets = JSON.stringify(n.buckets || []);   // Firestore는 배열 안 배열을 못 담는다
    doc.apneas = JSON.stringify(n.apneas || []);
    if (n.health) doc.health = JSON.stringify(n.health);
    if (n.day) doc.day = JSON.stringify(n.day);
    await col().doc(n.id).set(doc);
    await db.put('nights', n);
  }

  const localIds = new Map(local.map(n => [n.id, n]));
  for (const [id, r] of remote) {
    const l = localIds.get(id);
    if (l && l.updatedAt >= r.updatedAt) continue;
    progress(`받는 중: ${++down}`);
    const n = { ...r, buckets: JSON.parse(r.buckets || '[]'), apneas: JSON.parse(r.apneas || '[]') };
    if (typeof r.health === 'string') n.health = JSON.parse(r.health);
    if (typeof r.day === 'string') n.day = JSON.parse(r.day);
    for (const c of n.clips || []) c.remote = true;
    await db.put('nights', n);
  }
  return { up, down };
}
