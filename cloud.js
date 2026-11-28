// 學習遊戲屋：老師 Google 登入與雲端題庫（第一版）
// 題庫照舊先存在這台裝置；老師登入後，會自動備份到雲端，換一台電腦或平板登入也能拿到同一份題庫。
// 雲端資料放在 Firebase（Google 的服務），每位老師只能讀寫自己的資料（見 firestore.rules）。
import { firebaseConfig } from './firebase-config.js';

const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';
const GH = () => window.gameHouse;
const configured = !!(firebaseConfig && firebaseConfig.apiKey && !/請貼上/.test(firebaseConfig.apiKey));

let auth = null, db = null, fa = null, fs = null;
let user = null, state = configured ? 'loading' : 'off'; // off｜loading｜out｜syncing｜ok｜error
let msg = '', lastOk = 0, timer = null, busy = false, again = false;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const MAX_BYTES = 950000; // Firestore 一份資料最多約 1MB
const hash = str => { let h = 0x811c9dc5; for(let i = 0; i < str.length; i++){ h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36) + ':' + str.length; };
const bytes = str => new Blob([str]).size;

// 每台裝置記住「上次和雲端一致時」各題庫的樣子，用來判斷是這台改的還是別台改的
const metaKey = () => 'gamehouse-cloud-' + (user ? user.uid : '');
function getMeta(){ try{ const m = JSON.parse(localStorage.getItem(metaKey()) || '{}'); m.sets = m.sets || {}; return m; }catch(e){ return {sets:{}}; } }
function putMeta(m){ try{ localStorage.setItem(metaKey(), JSON.stringify(m)); }catch(e){} }

function statusText(){
  if(state === 'off') return '題目只存在這台裝置的瀏覽器裡。';
  if(state === 'out' || state === 'loading') return '題目只存在這台裝置。登入後會自動備份到雲端。';
  if(state === 'syncing') return '正在和雲端同步…';
  if(state === 'error') return msg || '雲端同步沒有成功，題目仍保存在這台裝置。';
  return (msg ? msg + '　' : '') + '已備份到雲端' + (lastOk ? '（' + new Date(lastOk).toLocaleTimeString('zh-TW', {hour:'2-digit', minute:'2-digit'}) + '）' : '') + '。';
}
function setStatus(){ const g = GH(); if(g) g.setStatus(statusText(), state === 'error'); }

function paint(){
  const el = document.getElementById('cloud-bar'); if(!el) return;
  let h;
  if(state === 'off') h = '<span>雲端備份還沒設定（請管理者填好 firebase-config.js）。</span>';
  else if(state === 'loading') h = '<span>正在連線…</span>';
  else if(!user) h = '<span>登入後，題庫會自動存到雲端，換裝置也能用。</span><button class="btn small blue" data-cloud="in">用 Google 帳號登入</button>';
  else h = (user.photoURL ? '<img src="' + esc(user.photoURL) + '" alt="" referrerpolicy="no-referrer">' : '') +
    '<span><b>' + esc(user.displayName || '老師') + '</b>　' + esc(user.email || '') + '</span>' +
    '<button class="btn small secondary" data-cloud="sync">立即同步</button><button class="btn small" data-cloud="out">登出</button>';
  el.innerHTML = '<div class="cloud-bar">' + h + '</div>';
}

function rerender(){
  const g = GH(); if(!g) return;
  // 學生正在玩的時候不打斷畫面，下次換頁就會看到新資料
  if(g.screen() !== 'play') g.render(); else setStatus();
}

// 把這台的題庫和雲端合併
async function syncNow(full){
  if(!user || !db) return;
  if(busy){ again = true; return; }
  busy = true; state = 'syncing'; msg = ''; setStatus();
  const g = GH(), store = g.getStore(), meta = getMeta(), uid = user.uid, now = Date.now();
  const col = fs.collection(db, 'teachers', uid, 'sets');
  let skipped = [], changed = false;
  try{
    if(full || !meta.loaded){
      // 1. 讀雲端
      const snap = await fs.getDocs(col), cloud = {};
      snap.forEach(d => { cloud[d.id] = d.data(); });
      const local = {}; store.sets.forEach(s => { local[s.id] = s; });
      for(const id in cloud){
        const c = cloud[id], l = local[id], m = meta.sets[id];
        if(c.deleted){
          if(l && (!m || hash(JSON.stringify(l)) === m.h)){ store.sets = store.sets.filter(s => s.id !== id); changed = true; }
          delete meta.sets[id]; continue;
        }
        let cs; try{ cs = JSON.parse(c.json); }catch(e){ continue; }
        if(!l){
          // 範例題庫每台裝置都會自動產生（編號不同）：換成雲端那一份，避免重複
          if(cs.sample){ const dup = store.sets.find(s => s.sample && s.name === cs.name && !meta.sets[s.id] && !cloud[s.id]); if(dup) store.sets = store.sets.filter(s => s !== dup); }
          store.sets.push(cs); meta.sets[id] = {h: hash(c.json), at: c.updatedAt || 0}; changed = true; continue;
        }
        const lj = JSON.stringify(l), lh = hash(lj);
        if(lh === hash(c.json)){ meta.sets[id] = {h: lh, at: c.updatedAt || 0}; continue; }
        const localEdited = !m || m.h !== lh, cloudNewer = !m || (c.updatedAt || 0) > (m.at || 0);
        if(!localEdited){ Object.assign(l, cs); Object.keys(l).forEach(k => { if(!(k in cs)) delete l[k]; }); meta.sets[id] = {h: hash(c.json), at: c.updatedAt || 0}; changed = true; }
        else if(cloudNewer && m){
          // 兩邊都改過：兩份都留著，這台的另存一份
          const copy = JSON.parse(lj); copy.id = 'c' + now.toString(36) + Math.random().toString(36).slice(2, 6); copy.name = (copy.name || '題庫') + '（這台裝置的版本）';
          Object.assign(l, cs); Object.keys(l).forEach(k => { if(!(k in cs)) delete l[k]; });
          store.sets.push(copy); meta.sets[id] = {h: hash(c.json), at: c.updatedAt || 0}; changed = true;
          msg = '有題庫在兩台裝置都改過，已兩份都保留。';
        }
        // 其他情形：這台比較新，下面會上傳
      }
      // 這台以前同步過、但雲端已經沒有的題庫：別台刪掉了
      for(const id in meta.sets){ if(!cloud[id]){ const l = local[id]; if(l && hash(JSON.stringify(l)) === meta.sets[id].h){ store.sets = store.sets.filter(s => s.id !== id); changed = true; } delete meta.sets[id]; } }
      // 作答紀錄
      try{
        const rd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'records'));
        if(rd.exists()){
          const r = rd.data(), cleared = Math.max(r.clearedAt || 0, meta.clearedAt || 0);
          let list = []; try{ list = JSON.parse(r.json || '[]'); }catch(e){}
          const seen = new Set(store.records.map(x => x.t));
          list.forEach(x => { if(!seen.has(x.t)) { store.records.push(x); changed = true; } });
          store.records = store.records.filter(x => x.t > cleared).sort((a, b) => b.t - a.t).slice(0, 100);
          meta.clearedAt = cleared;
        }
      }catch(e){}
      meta.loaded = 1;
      await fs.setDoc(fs.doc(db, 'teachers', uid), {name: user.displayName || '', email: user.email || '', lastSeen: now}, {merge: true});
    }
    // 2. 上傳這台改過的題庫
    const ids = new Set();
    for(const s of store.sets){
      ids.add(s.id);
      const j = JSON.stringify(s), h = hash(j), m = meta.sets[s.id];
      if(m && m.h === h) continue;
      if(bytes(j) > MAX_BYTES){ skipped.push(s.name || '未命名'); continue; }
      await fs.setDoc(fs.doc(col, s.id), {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', sample: !!s.sample, visibility: 'private', deleted: false, updatedAt: now});
      meta.sets[s.id] = {h, at: now};
    }
    // 3. 這台刪掉的題庫，雲端也標記刪除（別台下次同步時跟著刪）
    for(const id in meta.sets){ if(!ids.has(id)){ await fs.setDoc(fs.doc(col, id), {deleted: true, json: '', updatedAt: now}); delete meta.sets[id]; } }
    // 4. 作答紀錄（最近 100 筆）
    const rj = JSON.stringify(store.records), rh = hash(rj);
    if(store.records.length === 0 && meta.recH && meta.recH !== rh) meta.clearedAt = now;
    if(meta.recH !== rh && bytes(rj) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'records'), {json: rj, clearedAt: meta.clearedAt || 0, updatedAt: now}); meta.recH = rh; }
    putMeta(meta);
    state = 'ok'; lastOk = Date.now();
    if(skipped.length) msg = '「' + skipped.join('、') + '」圖片太大，只存在這台裝置。';
    if(changed){ g.save(); rerender(); } else setStatus();
  }catch(e){
    console.warn('雲端同步失敗', e);
    putMeta(meta);
    state = 'error';
    msg = (e && e.code === 'permission-denied') ? '雲端拒絕存取，請確認 Firebase 的安全規則已經貼上。' :
      (!navigator.onLine ? '目前沒有網路，題目先存在這台裝置，連上網路後會自動同步。' : '雲端同步沒有成功，題目仍保存在這台裝置，稍後會再試。');
    setStatus();
    clearTimeout(timer); timer = setTimeout(() => syncNow(false), 30000);
  }finally{
    busy = false;
    if(again){ again = false; syncNow(false); }
  }
}

function changed(){ if(!user) return; clearTimeout(timer); timer = setTimeout(() => syncNow(false), 2000); }

async function signIn(){
  try{ await fa.signInWithPopup(auth, new fa.GoogleAuthProvider()); }
  catch(e){
    if(e && (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment')) return fa.signInWithRedirect(auth, new fa.GoogleAuthProvider());
    if(e && e.code === 'auth/unauthorized-domain'){ state = 'error'; msg = '這個網址還沒加入 Firebase 的「已授權網域」。'; setStatus(); return; }
    if(e && e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request'){ state = 'error'; msg = '登入沒有成功，請再試一次。'; setStatus(); }
  }
}

document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-cloud]'); if(!b) return;
  e.preventDefault();
  const a = b.dataset.cloud;
  if(a === 'in') signIn();
  else if(a === 'out'){ fa.signOut(auth); }
  else if(a === 'sync') syncNow(true);
});
window.addEventListener('online', () => { if(user) syncNow(true); });
document.addEventListener('visibilitychange', () => { if(user && document.visibilityState === 'visible' && Date.now() - lastOk > 60000) syncNow(true); });

window.cloudSync = { changed, paint, statusText, ready(){}, syncNow };

async function start(){
  if(!configured){ paint(); return; }
  try{
    const [app, a, f] = await Promise.all([import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
    fa = a; fs = f;
    const fapp = app.initializeApp(firebaseConfig);
    auth = a.getAuth(fapp); auth.languageCode = 'zh-TW';
    db = f.getFirestore(fapp);
    a.onAuthStateChanged(auth, u => {
      user = u; state = u ? 'ok' : 'out'; msg = '';
      paint(); setStatus();
      if(u) syncNow(true);
    });
  }catch(e){
    console.warn('無法載入雲端功能', e);
    state = 'error'; msg = '無法連上雲端服務，題目仍保存在這台裝置。'; paint(); setStatus();
  }
}
start();
