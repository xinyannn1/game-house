// 步步學：老師 Google 登入與雲端題庫（第一版）
// 題庫照舊先存在這台裝置；老師登入後，會自動備份到雲端，換一台電腦或平板登入也能拿到同一份題庫。
// 雲端資料放在 Firebase（Google 的服務），每位老師只能讀寫自己的資料（見 firestore.rules）。
import { firebaseConfig } from './firebase-config.js';

const FB = 'https://www.gstatic.com/firebasejs/10.12.2/';
const GH = () => window.gameHouse;
const configured = !!(firebaseConfig && firebaseConfig.apiKey && !/請貼上/.test(firebaseConfig.apiKey));

let auth = null, db = null, fa = null, fs = null;
let user = null, state = configured ? 'loading' : 'off'; // off｜loading｜out｜syncing｜ok｜error
let msg = '', lastOk = 0, timer = null, busy = false, again = false;
let isAdmin = false, isOwner = false, adminCount = 0;

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const MAX_BYTES = 950000; // Firestore 一份資料最多約 1MB
const RECS_MAX = 2000;    // 作答紀錄最多留幾筆（和 index.html 一樣）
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
  else if(!user) h = '<span>登入後，題庫會自動存到雲端，換裝置也能用。</span><button class="btn small secondary" data-cloud="hub" data-tab="plaza">題庫廣場</button><button class="btn small blue" data-cloud="in">用 Google 帳號登入</button>';
  else h = (user.photoURL ? '<img src="' + esc(user.photoURL) + '" alt="" referrerpolicy="no-referrer">' : '') +
    '<span><b>' + esc(user.displayName || '老師') + '</b>　' + esc(user.email || '') + '</span>' +
    '<button class="btn small blue" data-cloud="hub" data-tab="plaza">題庫廣場</button>' +
    '<button class="btn small secondary" data-cloud="hub" data-tab="inbox">別人分享給我</button>' +
    (isAdmin ? '<button class="btn small secondary" data-cloud="hub" data-tab="admin">檢舉審核' + (adminCount ? '（' + adminCount + '）' : '') + '</button><button class="btn small secondary" data-cloud="hub" data-tab="admins">管理員名單</button>' : '') +
    '<button class="btn small secondary" data-cloud="sync">立即同步</button><button class="btn small" data-cloud="out">登出</button>';
  el.innerHTML = '<div class="cloud-bar">' + h + '</div>';
  addShareButtons();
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
      const pristine = new Set(g.freshSamples().map(g.sampleKey));
      for(const id in cloud){
        const c = cloud[id], l = local[id], m = meta.sets[id];
        if(c.deleted){
          if(l && (!m || hash(JSON.stringify(l)) === m.h)){ if(g.toTrash) g.toTrash(l); store.sets = store.sets.filter(s => s.id !== id); changed = true; }
          delete meta.sets[id]; continue;
        }
        let cs; try{ cs = JSON.parse(c.json); }catch(e){ continue; }
        if(!l){
          // 這台已經刪掉、還沒通知雲端的題庫：不要再抓回來（下面會在雲端標記刪除）
          if(m && (c.updatedAt || 0) <= (m.at || 0)) continue;
          // 內建範例改放在題庫廣場：雲端舊的、沒改過的範例不再抓回「我的題庫」，並在雲端標記刪除
          if(cs.sample && pristine.has(g.sampleKey(cs))){ meta.sets[id] = {h: 'sample', at: 0}; continue; }
          if(cs.sample) cs.sample = false;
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
      for(const id in meta.sets){ if(!cloud[id]){ const l = local[id]; if(l && hash(JSON.stringify(l)) === meta.sets[id].h){ if(g.toTrash) g.toTrash(l); store.sets = store.sets.filter(s => s.id !== id); changed = true; } delete meta.sets[id]; } }
      // 作答紀錄：每個月一份（teachers/{uid}/records/YYYY-MM），meta/records 放「清除全部」的時間與刪除學生的記號
      try{
        const rd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'records'));
        let list = [], cleared = Math.max(meta.clearedAt || 0, store.recClearedAt || 0), drop = {};
        if(rd.exists()){ const r = rd.data(); cleared = Math.max(cleared, r.clearedAt || 0); drop = r.drop || {}; try{ list = JSON.parse(r.json || '[]'); }catch(e){} }
        const ms = await fs.getDocs(fs.collection(db, 'teachers', uid, 'records'));
        ms.forEach(d => { try{ list = list.concat(JSON.parse(d.data().json || '[]')); }catch(e){} });
        const dr = Object.assign({}, store.recDrop || {});
        Object.keys(drop).forEach(k => { dr[k] = Math.max(dr[k] || 0, drop[k] || 0); });
        store.recDrop = dr; store.recClearedAt = cleared;
        const key = x => x.t + '|' + x.game + '|' + (x.sid || '');
        const seen = new Set(store.records.map(key));
        list.forEach(x => { if(x && x.t && !seen.has(key(x))){ store.records.push(x); seen.add(key(x)); changed = true; } });
        const keep = x => x.t > cleared && !(x.sid && dr[x.sid] && x.t <= dr[x.sid]);
        const before = store.records.length;
        store.records = store.records.filter(keep).sort((a, b) => b.t - a.t).slice(0, RECS_MAX);
        if(store.records.length !== before) changed = true;
        meta.clearedAt = cleared;
      }catch(e){}
      // 學生名單（代號與頭像）：依每位學生最後修改的時間合併
      try{
        const sd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'students'));
        if(sd.exists()){
          let list = []; try{ list = JSON.parse(sd.data().json || '[]'); }catch(e){}
          store.students = store.students || [];
          list.forEach(x => { if(!x || !x.id) return; const l = store.students.find(y => y.id === x.id);
            if(!l){ store.students.push(x); changed = true; } else if((x.at || 0) > (l.at || 0)){ Object.assign(l, x); changed = true; } });
        }
      }catch(e){}
      // 老師群組（常一起分享、共編的老師信箱）：依每個群組最後修改的時間合併
      try{
        const gd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'groups'));
        if(gd.exists()){
          let list = []; try{ list = JSON.parse(gd.data().json || '[]'); }catch(e){}
          store.groups = store.groups || [];
          list.forEach(x => { if(!x || !x.id) return; const l = store.groups.find(y => y.id === x.id);
            if(!l){ store.groups.push(x); changed = true; } else if((x.at || 0) > (l.at || 0)){ Object.assign(l, x); changed = true; } });
        }
      }catch(e){}
      // 班級（學生的班級、組別寫在學生名單裡）
      try{
        const cd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'classes'));
        if(cd.exists()){
          let list = []; try{ list = JSON.parse(cd.data().json || '[]'); }catch(e){}
          store.classes = store.classes || [];
          list.forEach(x => { if(!x || !x.id) return; const l = store.classes.find(y => y.id === x.id);
            if(!l){ store.classes.push(x); changed = true; } else if((x.at || 0) > (l.at || 0)){ Object.assign(l, x); changed = true; } });
        }
      }catch(e){}
      // 學生題組（好幾個「題庫＋遊戲」共用一個學生連結）：依每個題組最後修改的時間合併
      try{
        const pd = await fs.getDoc(fs.doc(db, 'teachers', uid, 'meta', 'packs'));
        if(pd.exists()){
          let list = []; try{ list = JSON.parse(pd.data().json || '[]'); }catch(e){}
          store.packs = store.packs || [];
          list.forEach(x => { if(!x || !x.id) return; const l = store.packs.find(y => y.id === x.id);
            if(!l){ store.packs.push(x); changed = true; } else if((x.at || 0) > (l.at || 0)){ Object.assign(l, x); changed = true; } });
        }
      }catch(e){}
      meta.loaded = 1;
      await fs.setDoc(fs.doc(db, 'teachers', uid), {name: user.displayName || '', email: user.email || '', lastSeen: now}, {merge: true});
    }
    // 2. 上傳這台改過的題庫
    const ids = new Set();
    for(const s of store.sets){
      ids.add(s.id);
      if(isCollab(s)) continue; // 共編題庫另外存在 collab/，見 syncCollab
      const j = JSON.stringify(s), h = hash(j), m = meta.sets[s.id];
      if(m && m.h === h) continue;
      if(bytes(j) > MAX_BYTES){ skipped.push(s.name || '未命名'); continue; }
      await fs.setDoc(fs.doc(col, s.id), {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', sample: !!s.sample, visibility: (s.share && s.share.mode) || 'private', deleted: false, updatedAt: now});
      await publish(s, meta, now);
      meta.sets[s.id] = {h, at: now};
    }
    // 3. 這台刪掉的題庫，雲端也標記刪除（別台下次同步時跟著刪）
    for(const id in meta.sets){ if(!ids.has(id)){ await fs.setDoc(fs.doc(col, id), {deleted: true, json: '', updatedAt: now}); await unpublish(id, meta); delete meta.sets[id]; } }
    if(await syncCollab(full, store, meta, now)) changed = true;
    if(await syncClasses(full, store, meta, now)) changed = true;
    // 4. 作答紀錄（每個月一份）、清除與刪除學生的記號、學生名單
    const byM = {};
    store.records.forEach(x => { if(x.by) return; const d = new Date(x.t), m = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); (byM[m] = byM[m] || []).push(x); });
    meta.recM = meta.recM || {};
    for(const m in byM){ const j = JSON.stringify(byM[m]), h = hash(j); if(meta.recM[m] !== h){ if(bytes(j) < MAX_BYTES) await fs.setDoc(fs.doc(db, 'teachers', uid, 'records', m), {json: j, updatedAt: now}); meta.recM[m] = h; } }
    for(const m in meta.recM){ if(!byM[m]){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'records', m), {json: '[]', updatedAt: now}); delete meta.recM[m]; } }
    meta.clearedAt = Math.max(meta.clearedAt || 0, store.recClearedAt || 0);
    const mj = JSON.stringify({c: meta.clearedAt, d: store.recDrop || {}});
    if(meta.recMeta !== hash(mj)){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'records'), {json: '[]', clearedAt: meta.clearedAt, drop: store.recDrop || {}, updatedAt: now}); meta.recMeta = hash(mj); }
    const sj = JSON.stringify(store.students || []);
    if(meta.stuH !== hash(sj) && bytes(sj) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'students'), {json: sj, updatedAt: now}); meta.stuH = hash(sj); }
    const gj = JSON.stringify(store.groups || []);
    if(meta.grpH !== hash(gj) && bytes(gj) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'groups'), {json: gj, updatedAt: now}); meta.grpH = hash(gj); }
    const cj = JSON.stringify(store.classes || []);
    if(meta.clsH !== hash(cj) && bytes(cj) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'classes'), {json: cj, updatedAt: now}); meta.clsH = hash(cj); }
    const pj = JSON.stringify(store.packs || []);
    if(meta.packH !== hash(pj) && bytes(pj) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'teachers', uid, 'meta', 'packs'), {json: pj, updatedAt: now}); meta.packH = hash(pj); }
    await publishPacks(store, meta, now);
    putMeta(meta);
    state = 'ok'; lastOk = Date.now();
    if(skipped.length) msg = '「' + skipped.join('、') + '」圖片太大，只存在這台裝置。';
    if(changed){ g.save(); rerender(); } else setStatus();
  }catch(e){
    console.warn('雲端同步失敗', e);
    putMeta(meta);
    state = 'error';
    msg = (e && e.code === 'permission-denied') ? '雲端拒絕存取，請確認 Firebase 的安全規則已經貼上。' :
      (e && e.message === 'share-too-big') ? '有分享的題庫圖片太多，無法分享（一份最多約 1MB）。' :
      (!navigator.onLine ? '目前沒有網路，題目先存在這台裝置，連上網路後會自動同步。' : '雲端同步沒有成功，題目仍保存在這台裝置，稍後會再試。');
    setStatus();
    clearTimeout(timer); timer = setTimeout(() => syncNow(false), 30000);
  }finally{
    busy = false;
    if(again){ again = false; syncNow(false); }
  }
}

// 登出：共用電腦（電腦教室、白板）可以順便清除這台裝置的題庫、紀錄與學生名單
function openSignOut(){
  const g = GH(), sets = g.getStore().sets, n = sets.length, big = sets.filter(x => bytes(JSON.stringify(x)) > MAX_BYTES).map(x => x.name || '未命名');
  openCloudModal('<h2>登出</h2>' +
    '<p>這是共用的電腦或電子白板嗎？可以順便清除這台裝置上的題庫（' + n + ' 份）、作答紀錄、學生名單、最近刪除、轉盤名單與老師錄音。雲端上的題庫不會被刪除，下次登入就會回來。</p>' +
    (big.length ? '<p class="cloud-note">' + esc('「' + big.join('、') + '」圖片太多，只存在這台裝置；清除後就沒有了。') + '</p>' : '') +
    '<p class="cloud-msg" role="status">' + (state !== 'ok' ? esc('目前還沒和雲端同步完成，清除後沒備份到的題庫會不見。建議先按「保留」登出，或等同步完成再清除。') : '') + '</p>' +
    '<div class="row-actions"><button class="btn" data-cloud="close">取消</button><button class="btn secondary" data-cloud="out-keep">登出，保留這台的題庫</button><button class="btn danger" data-cloud="out-clear">登出並清除這台的資料</button></div>');
}
async function signOutNow(clear){
  const g = GH();
  if(clear){
    if(busy){ say('正在同步，請稍等幾秒再按一次。', true); return; }
    try{ localStorage.removeItem(metaKey()); }catch(e){}
    if(g.clearDevice) await g.clearDevice();
  }
  closeCloudModal();
  try{ await fa.signOut(auth); }catch(e){}
  if(clear && g.setStatus) g.setStatus('已登出，並清除這台裝置上的題庫與紀錄。');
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
  else if(a === 'out') openSignOut();
  else if(a === 'out-keep') signOutNow(false);
  else if(a === 'out-clear') signOutNow(true);
  else if(a === 'sync') syncNow(true);
  else onShareClick(a, b);
});
window.addEventListener('online', () => { if(user) syncNow(true); });
document.addEventListener('visibilitychange', () => { if(user && document.visibilityState === 'visible' && Date.now() - lastOk > 60000) syncNow(true); });

window.cloudSync = { changed, paint, statusText, ready(){}, syncNow, signedIn: () => !!user };

async function start(){
  if(!configured){ paint(); { const g = GH(); if(g && g.kioskId && g.kioskId()) g.kioskLoaded(null, 'gone'); if(g && g.packId && g.packId()) g.packLoaded(null, null, 'gone'); } return; }
  try{
    const [app, a, f] = await Promise.all([import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
    fa = a; fs = f;
    const fapp = app.initializeApp(firebaseConfig);
    auth = a.getAuth(fapp); auth.languageCode = 'zh-TW';
    db = f.getFirestore(fapp);
    // 本機測試用（正式網站不會用到）
    if(firebaseConfig.emulator){ f.connectFirestoreEmulator(db, '127.0.0.1', 8089); a.connectAuthEmulator(auth, 'http://127.0.0.1:9099', {disableWarnings: true}); window.__cloudTest = {fa: a, auth}; }
    loadKiosk();
    a.onAuthStateChanged(auth, u => {
      user = u; state = u ? 'ok' : 'out'; msg = ''; isAdmin = false; isOwner = false; adminCount = 0;
      paint(); setStatus();
      if(u){ syncNow(true); checkAdmin(); } else closeCloudModal();
    });
  }catch(e){
    { const g = GH(), why = navigator.onLine ? 'gone' : 'offline'; if(g && g.kioskId && g.kioskId()) g.kioskLoaded(null, why); if(g && g.packId && g.packId()) g.packLoaded(null, null, why); }
    console.warn('無法載入雲端功能', e);
    state = 'error'; msg = '無法連上雲端服務，題目仍保存在這台裝置。'; paint(); setStatus();
  }
}
/* ================= 題庫共享 =================
   每份題庫可以設定：私人（預設）／分享給指定老師（用 Gmail）／公開到題庫廣場。
   分享出去的是一份副本（shared/老師編號_題庫編號），別的老師只能「複製到我的題庫」，不會改到原作者的版本。
   公開的題庫可以被檢舉，被檢舉後先隱藏，等管理者審核。 */
const emailOK = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const normEmails = v => [...new Set(String(v || '').split(/[\s,，、;；]+/).map(x => x.trim().toLowerCase()).filter(Boolean))];
const myEmail = () => String((user && user.email) || '').toLowerCase();
const shareId = id => user.uid + '_' + id;
const MODE_TXT = {private: '私人', people: '分享給指定老師', public: '公開到題庫廣場'};

function shareContent(s, now){
  const copy = JSON.parse(JSON.stringify(s)); delete copy.share; copy.sample = false;
  const j = JSON.stringify(copy);
  if(bytes(j) > MAX_BYTES) throw new Error('share-too-big');
  return {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', tags: Array.isArray(s.tags) ? s.tags : [],
    qn: Array.isArray(s.questions) ? s.questions.length : 0, ownerUid: user.uid, ownerName: user.displayName || '老師',
    setId: s.id, visibility: s.share.mode === 'public' ? 'public' : s.share.mode === 'people' ? 'people' : 'link', link: !!s.share.link, updatedAt: now};
}
async function publish(s, meta, now){
  meta.shared = meta.shared || {};
  const mode = s.share && s.share.mode;
  if((!mode || mode === 'private') && !(s.share && s.share.link)){ if(meta.shared[s.id]) await unpublish(s.id, meta); return; }
  const ref = fs.doc(db, 'shared', shareId(s.id)), c = shareContent(s, now);
  const cur = await fs.getDoc(ref);
  if(cur.exists()) await fs.updateDoc(ref, c);
  else await fs.setDoc(ref, Object.assign({}, c, {hidden: false, reports: 0, copies: 0}));
  const emails = mode === 'people' ? normEmails((s.share.emails || []).join(' ')).filter(emailOK) : [];
  const prev = (meta.shared[s.id] && meta.shared[s.id].emails) || [];
  for(const e of emails) await fs.setDoc(fs.doc(db, 'shareTo', e, 'items', shareId(s.id)), {ownerUid: user.uid, setId: s.id, shareId: shareId(s.id), ownerName: c.ownerName, name: c.name, subject: c.subject, grade: c.grade, t: now});
  for(const e of prev) if(!emails.includes(e)) await fs.deleteDoc(fs.doc(db, 'shareTo', e, 'items', shareId(s.id))).catch(() => {});
  meta.shared[s.id] = {emails};
}
async function unpublish(id, meta){
  meta.shared = meta.shared || {};
  const prev = (meta.shared[id] && meta.shared[id].emails) || [];
  for(const e of prev) await fs.deleteDoc(fs.doc(db, 'shareTo', e, 'items', shareId(id))).catch(() => {});
  await fs.deleteDoc(fs.doc(db, 'shared', shareId(id))).catch(() => {});
  delete meta.shared[id];
}

// 管理者：能讀到被隱藏的題庫就是管理者（信箱只寫在 Firebase 的安全規則裡，不放在網頁）
async function checkAdmin(){
  try{
    const q = fs.query(fs.collection(db, 'shared'), fs.where('hidden', '==', true), fs.limit(50));
    const snap = await fs.getDocs(q);
    isAdmin = true; adminCount = 0; snap.forEach(d => { if(!d.data().blocked) adminCount++; });
  }catch(e){ isAdmin = false; }
  isOwner = false;
  if(isAdmin) try{ await fs.getDoc(fs.doc(db, 'config', 'owner')); isOwner = true; }catch(e){}
  paint();
}

/* ---------- 畫面 ---------- */
// 在老師專區每份題庫的「刪除」前面加上「分享」按鈕
function addShareButtons(){
  if(!user) return;
  const g = GH(); if(!g) return;
  document.querySelectorAll('.set-head').forEach(h => {
    if(h.querySelector('[data-cloud="packs"]')) return;
    const b = document.createElement('button'); b.className = 'btn secondary'; b.dataset.cloud = 'packs'; b.textContent = '學生題組';
    b.setAttribute('aria-label', '學生題組：把好幾個題庫和遊戲打包成一個學生連結');
    const help = h.querySelector('[data-act="sets-help"]'); h.insertBefore(b, help || null);
  });
  document.querySelectorAll('[data-act="del-set"][data-id]').forEach(del => {
    const id = del.dataset.id, s = g.getStore().sets.find(x => x.id === id);
    if(!s) return;
    const mode = (s.share && s.share.mode) || 'private';
    const label = isCollab(s) ? (s.collab.owner ? '共編（' + (s.collab.editors || []).length + ' 位）' : '共編') : mode === 'public' ? '已公開' : mode === 'people' ? '已分享' : '分享';
    let b = del.parentNode.querySelector('[data-cloud="share"]');
    if(!b){ b = document.createElement('button'); b.className = 'btn small secondary'; b.dataset.cloud = 'share'; b.dataset.id = id; del.parentNode.insertBefore(b, del); }
    if(b.textContent !== label) b.textContent = label;
    b.setAttribute('aria-label', '分享設定：' + (s.name || '題庫') + '（目前' + MODE_TXT[mode] + '）');
    let k = del.parentNode.querySelector('[data-cloud="kid"]');
    if(!k){ k = document.createElement('button'); k.className = 'btn small secondary'; k.dataset.cloud = 'kid'; k.dataset.id = id; del.parentNode.insertBefore(k, b); }
    const kl = s.share && s.share.link ? '學生連結' : '開給學生';
    if(k.textContent !== kl) k.textContent = kl;
  });
}
new MutationObserver(() => addShareButtons()).observe(document.getElementById('app') || document.body, {childList: true, subtree: true});

let modal = null, lastFocus = null;
function openCloudModal(html, wide){
  closeCloudModal(true);
  lastFocus = document.activeElement;
  modal = document.createElement('div');
  modal.className = 'modal-back cloud-back';
  modal.innerHTML = '<div class="modal cloud-modal' + (wide ? ' wide' : '') + '" role="dialog" aria-modal="true" tabindex="-1">' + html + '</div>';
  document.body.appendChild(modal);
  const box = modal.firstChild; try{ box.focus({preventScroll: true}); }catch(e){}
  return box;
}
function closeCloudModal(silent){
  if(!modal) return;
  modal.remove(); modal = null;
  if(!silent && lastFocus && lastFocus.focus) try{ lastFocus.focus({preventScroll: true}); }catch(e){}
}
document.addEventListener('keydown', e => { if(modal && e.key === 'Escape'){ e.preventDefault(); e.stopPropagation(); closeCloudModal(); } }, true);
document.addEventListener('click', e => { if(modal && e.target === modal) closeCloudModal(); });
const box = () => modal && modal.firstChild;
const say = (txt, warn) => { hub.flash = {txt, warn}; const el = modal && modal.querySelector('.cloud-msg'); if(el){ el.textContent = txt; el.classList.toggle('warn', !!warn); } };
const errTxt = e => (e && e.code === 'permission-denied') ? '雲端拒絕存取，請管理者確認 Firebase 的安全規則是最新版。' : (!navigator.onLine ? '目前沒有網路，請連上網路再試。' : '沒有成功，請稍後再試。');

/* 分享設定 */
/* 共享班級：classes/{老師編號_班級編號}，學生名單在 students（JSON），每位老師的作答紀錄在 records/{老師編號_年-月} */
const CLASS_MAX = 20;
const monthOf = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
const rosterOf = (store, lid) => (store.students || []).filter(x => x.cls === lid).map(x => { const y = Object.assign({}, x); delete y.cls; return y; }).sort((a, b) => a.id < b.id ? -1 : 1);
async function dropClassDoc(cid){
  try{ const rs = await fs.getDocs(fs.collection(db, 'classes', cid, 'records')); for(const d of rs.docs) await fs.deleteDoc(d.ref); }catch(e){}
  try{ await fs.deleteDoc(fs.doc(db, 'classes', cid)); }catch(e){}
}
async function syncClasses(full, store, meta, now){
  let changed = false;
  meta.cls = meta.cls || {}; meta.clsR = meta.clsR || {};
  store.classes = store.classes || []; store.students = store.students || [];
  const uid = user.uid, me = myEmail();
  const lidOf = (cid, own) => own ? cid.slice(uid.length + 1) : 'x-' + cid;
  // 1. 讀雲端：自己建立的、別人邀請自己的
  if(full){
    const docs = {};
    try{
      const [a, b] = await Promise.all([
        fs.getDocs(fs.query(fs.collection(db, 'classes'), fs.where('ownerUid', '==', uid))),
        fs.getDocs(fs.query(fs.collection(db, 'classes'), fs.where('members', 'array-contains', me)))]);
      a.forEach(d => { docs[d.id] = d.data(); }); b.forEach(d => { docs[d.id] = d.data(); });
    }catch(e){ return false; }
    // 被移出或班級已刪除：拿掉這台的共享班級、它的學生與別的老師的紀錄
    for(const c of store.classes.filter(x => x.ext && !x.del)){
      if(docs[c.ext.cid]) continue;
      const gone = new Set(store.students.filter(x => x.cls === c.id).map(x => x.id));
      store.students = store.students.filter(x => x.cls !== c.id);
      store.records = store.records.filter(r => !(r.by && gone.has(r.sid)));
      c.del = true; c.name = ''; c.at = now; delete meta.cls[c.ext.cid]; changed = true;
    }
    for(const cid in docs){
      const d = docs[cid], own = d.ownerUid === uid, lid = lidOf(cid, own);
      let c = store.classes.find(x => x.id === lid);
      if(own && c && c.del){ await dropClassDoc(cid); delete meta.cls[cid]; continue; } // 這台已經刪掉的班級
      if(!c){ if(!own && meta.cls[cid] && meta.cls[cid].left) continue; c = {id: lid, name: d.name || '班級', at: now}; store.classes.push(c); changed = true; }
      if(c.del) continue;
      if(own) c.share = Object.assign({}, c.share, {emails: d.members || [], cid});
      else { const ext = {cid, ownerName: d.ownerName || '', members: d.members || []}; if(JSON.stringify(c.ext) !== JSON.stringify(ext) || c.name !== d.name){ c.ext = ext; c.name = d.name || c.name; changed = true; } }
      let list = []; try{ list = JSON.parse(d.students || '[]'); }catch(e){}
      list.forEach(x => { if(!x || !x.id) return; const l = store.students.find(y => y.id === x.id);
        if(!l){ store.students.push(Object.assign({}, x, {cls: lid})); changed = true; }
        else if((x.at || 0) > (l.at || 0)){ Object.assign(l, x, {cls: lid}); changed = true; } });
      // 別的老師記的作答紀錄
      try{
        const rs = await fs.getDocs(fs.collection(db, 'classes', cid, 'records'));
        const key = x => x.t + '|' + x.game + '|' + (x.sid || ''), seen = new Set(store.records.map(key));
        rs.forEach(r => { if(r.id.startsWith(uid + '_')) return; const by = r.id.slice(0, r.id.lastIndexOf('_'));
          let rl = []; try{ rl = JSON.parse(r.data().json || '[]'); }catch(e){}
          rl.forEach(x => { if(x && x.t && !seen.has(key(x))){ store.records.push(Object.assign({}, x, {by, byName: r.data().name || ''})); seen.add(key(x)); changed = true; } }); });
      }catch(e){}
    }
    if(changed) store.records.sort((a, b) => b.t - a.t);
  }
  // 2. 上傳：班級資料、學生名單、自己記的紀錄
  for(const c of store.classes){
    if(c.del){ const cid = uid + '_' + c.id; if(!c.ext && meta.cls[cid]){ await dropClassDoc(cid); delete meta.cls[cid]; } continue; }
    const own = !c.ext, cid = own ? uid + '_' + c.id : c.ext.cid;
    const emails = own ? ((c.share && c.share.emails) || []) : null;
    if(own && !emails.length){ if(meta.cls[cid] || (c.share && c.share.cid)){ await dropClassDoc(cid); delete meta.cls[cid]; delete c.share; changed = true; } continue; }
    if(!own && meta.cls[cid] && meta.cls[cid].left) continue;
    const sj = JSON.stringify(rosterOf(store, c.id)), h = hash(sj + '|' + (own ? c.name + emails.join(',') : ''));
    const ref = fs.doc(db, 'classes', cid);
    try{
      if(!meta.cls[cid] || meta.cls[cid].h !== h){
        if(own) await fs.setDoc(ref, {ownerUid: uid, ownerName: user.displayName || '老師', name: c.name || '班級', members: emails, students: sj, updatedAt: now, updatedBy: user.displayName || ''});
        else await fs.updateDoc(ref, {students: sj, updatedAt: now, updatedBy: user.displayName || ''});
        meta.cls[cid] = {h}; if(own) c.share = Object.assign({}, c.share, {cid});
      }
      const ids = new Set(store.students.filter(x => x.cls === c.id).map(x => x.id)), byM = {};
      store.records.forEach(r => { if(!r.by && ids.has(r.sid)) (byM[monthOf(r.t)] = byM[monthOf(r.t)] || []).push(r); });
      for(const m in byM){ const j = JSON.stringify(byM[m]), k = cid + '|' + m, rh = hash(j);
        if(meta.clsR[k] !== rh && bytes(j) < MAX_BYTES){ await fs.setDoc(fs.doc(db, 'classes', cid, 'records', uid + '_' + m), {json: j, name: user.displayName || '', updatedAt: now}); meta.clsR[k] = rh; } }
      for(const k in meta.clsR){ if(!k.startsWith(cid + '|')) continue; const m = k.slice(cid.length + 1);
        if(!byM[m]){ await fs.setDoc(fs.doc(db, 'classes', cid, 'records', uid + '_' + m), {json: '[]', name: user.displayName || '', updatedAt: now}); delete meta.clsR[k]; } }
    }catch(e){ console.warn('class sync', e); }
  }
  return changed;
}
// 老師專區「學生名單」的共享按鈕
function openClassShare(lid){
  const g = GH(), st = g.getStore(), c = (st.classes || []).find(x => x.id === lid && !x.del); if(!c) return;
  if(!user){ g.setStatus('請先登入，才能和同班老師共享班級。', true); return; }
  if(c.ext){
    openCloudModal('<h2>共享班級「' + esc(c.name) + '」</h2>' +
      '<p>這個班級是 ' + esc(c.ext.ownerName || '其他老師') + ' 建立、和您共享的。您和其他同班老師都能新增或修改學生、填組別，大家記的作答紀錄會合在一起，IEP 報表看得到全部。</p>' +
      '<p class="cloud-note">同班老師：' + esc([c.ext.ownerName || '建立的老師'].concat(c.ext.members || []).join('、')) + '</p>' +
      '<p class="cloud-msg" role="status"></p>' +
      '<div class="row-actions"><button class="btn" data-cloud="close">關閉</button><button class="btn danger" data-cloud="cls-leave" data-c="' + esc(lid) + '">退出共享</button></div>');
    return;
  }
  const em = (c.share && c.share.emails) || [];
  openCloudModal('<h2>共享班級「' + esc(c.name) + '」</h2>' +
    '<p>輸入同班老師的 Gmail，對方登入後，「學生與紀錄」就會出現這個班級。大家都能新增或修改學生、填組別；每位老師帶學生玩的作答紀錄會合在一起，IEP 報表看得到全部。</p>' +
    '<label for="cloud-cls">同班老師的 Gmail（最多 ' + CLASS_MAX + ' 位，用空白或逗號分開）</label>' +
    '<textarea id="cloud-cls" rows="3" placeholder="例如：teacher.chen@gmail.com">' + esc(em.join('\n')) + '</textarea>' + grpBar('cloud-cls') +
    '<label class="cloud-check"><input type="checkbox" id="cloud-cls-ok"' + (em.length ? ' checked' : '') + '><span>我確認學生名單用的是<b>代號或暱稱</b>，而且這幾位老師都是這個班的老師。</span></label>' +
    '<p class="cloud-note">只有您能改班級名稱和同班老師名單。要停止共享，把信箱清空再儲存。</p>' +
    '<p class="cloud-msg" role="status"></p>' +
    '<div class="row-actions"><button class="btn" data-cloud="close">取消</button><button class="btn primary" data-cloud="cls-save" data-c="' + esc(lid) + '">儲存</button></div>');
}
function saveClassShare(lid){
  const g = GH(), st = g.getStore(), c = (st.classes || []).find(x => x.id === lid && !x.del), b = box(); if(!c || !b) return;
  const em = normEmails(b.querySelector('#cloud-cls').value).filter(e => e !== myEmail()), bad = em.filter(e => !emailOK(e));
  if(bad.length){ say('這些信箱格式不對：' + bad.join('、'), true); return; }
  if(em.length > CLASS_MAX){ say('最多 ' + CLASS_MAX + ' 位老師。', true); return; }
  if(em.length && !b.querySelector('#cloud-cls-ok').checked){ say('請先勾選確認。', true); b.querySelector('#cloud-cls-ok').focus(); return; }
  c.share = Object.assign({}, c.share, {emails: em}); c.at = Date.now();
  g.save(); closeCloudModal(); g.render();
  g.setStatus(em.length ? '正在和同班老師共享…' : '正在停止共享…'); syncNow(false);
}
async function leaveClass(lid){
  const g = GH(), st = g.getStore(), c = (st.classes || []).find(x => x.id === lid); if(!c || !c.ext) return;
  const meta = getMeta(), cid = c.ext.cid;
  try{ const ref = fs.doc(db, 'classes', cid), d = await fs.getDoc(ref);
    if(d.exists()) await fs.updateDoc(ref, {members: (d.data().members || []).filter(e => e !== myEmail()), updatedAt: Date.now()});
  }catch(e){ say(errTxt(e), true); return; }
  const gone = new Set(st.students.filter(x => x.cls === lid).map(x => x.id));
  st.students = st.students.filter(x => x.cls !== lid);
  st.records = st.records.filter(r => !(r.by && gone.has(r.sid)));
  c.del = true; c.name = ''; c.at = Date.now();
  meta.cls = meta.cls || {}; meta.cls[cid] = {left: true}; putMeta(meta);
  g.save(); closeCloudModal(); g.render(); g.setStatus('已退出共享班級。');
}
/* 老師群組：把常一起分享、共編的老師信箱存成一組，分享時按一下就加進去 */
const GROUP_MAX = 30, GROUP_EMAILS = 50;
const groups = () => ((GH() && GH().getStore().groups) || []).filter(x => !x.del);
function grpBar(target){
  const gs = groups();
  return '<div class="cloud-grp" data-for="' + target + '">' +
    (gs.length ? '<span class="cloud-grp-l">加入群組：</span>' + gs.map(x => '<button type="button" class="btn small secondary" data-cloud="grp-add" data-gid="' + esc(x.id) + '" data-for="' + target + '">＋ ' + esc(x.name) + '（' + x.emails.length + '）</button>').join('') : '<span class="cloud-grp-l">常常分享給同一群老師？可以把下面的信箱存成群組，下次按一下就加進來。</span>') +
    '<button type="button" class="btn small" data-cloud="grp-new" data-for="' + target + '">把這些信箱存成群組</button>' +
    (gs.length ? '<button type="button" class="btn small" data-cloud="grp-list" data-for="' + target + '">管理群組</button>' : '') +
    '<div class="cloud-grp-panel" hidden></div></div>';
}
function grpRefresh(){
  const b = box(); if(!b) return;
  b.querySelectorAll('.cloud-grp').forEach(el => { const t = el.dataset.for; el.outerHTML = grpBar(t); });
}
function grpClick(a, btn){
  const b = box(); if(!b) return;
  const t = btn.dataset.for, ta = t && b.querySelector('#' + t), bar = btn.closest('.cloud-grp'), panel = bar && bar.querySelector('.cloud-grp-panel');
  const g = GH(), st = g.getStore();
  if(a === 'grp-add'){
    const x = groups().find(y => y.id === btn.dataset.gid); if(!x || !ta) return;
    const now = normEmails(ta.value), add = x.emails.filter(e => !now.includes(e) && e !== myEmail());
    ta.value = now.concat(add).join('\n');
    if(t === 'cloud-em'){ const r = b.querySelector('input[name="cloud-mode"][value="people"]'); if(r && !r.checked && !b.querySelector('input[name="cloud-mode"][value="public"]').checked){ r.checked = true; r.dispatchEvent(new Event('change', {bubbles: true})); } }
    say(add.length ? '已加入「' + x.name + '」的 ' + add.length + ' 位老師。' : '「' + x.name + '」的老師都已經在名單裡了。');
  } else if(a === 'grp-new'){
    const em = normEmails(ta ? ta.value : '').filter(e => e !== myEmail());
    if(!em.length){ say('請先在上面輸入老師的 Gmail，再存成群組。', true); if(ta) ta.focus(); return; }
    panel.hidden = false;
    panel.innerHTML = '<label for="cloud-grp-name">群組名稱（例如：資源班夥伴）</label><div class="cloud-grp-row"><input id="cloud-grp-name" maxlength="20" autocomplete="off"><button type="button" class="btn small blue" data-cloud="grp-new-ok" data-for="' + t + '">存成群組（' + em.length + ' 位）</button></div><small class="cloud-note">用已經有的群組名稱存，就會換成這次的信箱。</small>';
    panel.querySelector('input').focus();
  } else if(a === 'grp-new-ok'){
    const name = (b.querySelector('#cloud-grp-name') || {}).value.trim();
    const em = normEmails(ta ? ta.value : '').filter(e => e !== myEmail());
    const bad = em.filter(e => !emailOK(e));
    if(!name){ say('請輸入群組名稱。', true); return; }
    if(bad.length){ say('這些信箱格式不對：' + bad.join('、'), true); return; }
    if(em.length > GROUP_EMAILS){ say('一個群組最多 ' + GROUP_EMAILS + ' 位老師。', true); return; }
    st.groups = st.groups || [];
    let x = st.groups.find(y => !y.del && y.name === name);
    if(!x){
      if(groups().length >= GROUP_MAX){ say('群組最多 ' + GROUP_MAX + ' 個，請先刪掉不用的群組。', true); return; }
      x = {id: 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name}; st.groups.push(x);
    }
    Object.assign(x, {emails: em, at: Date.now()});
    g.save(); grpRefresh(); say('已存成群組「' + name + '」（' + em.length + ' 位老師）。');
  } else if(a === 'grp-list'){
    panel.hidden = !panel.hidden;
    panel.innerHTML = '<ul class="cloud-admins">' + groups().map(x => '<li><span><b>' + esc(x.name) + '</b>（' + x.emails.length + ' 位）<small class="cloud-note">' + esc(x.emails.join('、')) + '</small></span><button type="button" class="btn small danger" data-cloud="grp-del" data-gid="' + esc(x.id) + '" aria-label="刪除群組 ' + esc(x.name) + '">刪除</button></li>').join('') + '</ul>' +
      '<small class="cloud-note">要修改群組：先按「＋ 群組名稱」加進名單，改好信箱後，再用同一個名稱存成群組。刪除群組不會影響已經分享出去的題庫。</small>';
  } else if(a === 'grp-del'){
    const x = (st.groups || []).find(y => y.id === btn.dataset.gid); if(!x) return;
    x.del = true; x.emails = []; x.at = Date.now();
    g.save(); grpRefresh(); say('已刪除群組「' + x.name + '」。');
  }
}
async function openShare(id){
  const g = GH(), s = g.getStore().sets.find(x => x.id === id); if(!s) return;
  if(isCollab(s) && !s.collab.owner){
    openCloudModal('<h2>共編題庫「' + esc(s.name || '題庫') + '」</h2>' +
      '<p>這是 ' + esc(s.collab.ownerName || '其他老師') + ' 邀請您一起編輯的題庫。您修改後，其他共編老師下次同步就會看到。' + (s.collab.by ? '最近一次是 ' + esc(s.collab.by) + ' 修改的。' : '') + '</p>' +
      '<p class="cloud-note">一起編輯的老師：' + esc([s.collab.ownerName || '作者'].concat(s.collab.editors || []).join('、')) + '</p>' +
      '<p class="cloud-msg" role="status"></p>' +
      '<div class="row-actions"><button class="btn" data-cloud="close">關閉</button><button class="btn danger" data-cloud="collab-leave" data-id="' + esc(id) + '">退出共編</button></div>');
    return;
  }
  const sh = s.share || {mode: 'private', emails: []};
  const radio = (v, txt, note) => '<label class="cloud-opt"><input type="radio" name="cloud-mode" value="' + v + '"' + ((sh.mode || 'private') === v ? ' checked' : '') + '><span><b>' + txt + '</b><small>' + note + '</small></span></label>';
  openCloudModal(
    '<h2>分享「' + esc(s.name || '題庫') + '」</h2>' +
    '<fieldset class="cloud-modes"><legend>誰可以看到這份題庫？</legend>' +
      radio('private', '私人', '只有您自己看得到。') +
      radio('people', '分享給指定老師', '輸入對方的 Gmail，對方登入後在「別人分享給我」看到。') +
      radio('public', '公開到題庫廣場', '所有登入的老師都能搜尋、複製。') +
    '</fieldset>' +
    '<div class="cloud-emails"' + (sh.mode === 'people' ? '' : ' hidden') + '><label for="cloud-em">對方的 Gmail（可以輸入好幾個，用空白或逗號分開）</label>' +
      '<textarea id="cloud-em" rows="3" placeholder="例如：teacher.wang@gmail.com">' + esc((sh.emails || []).join('\n')) + '</textarea>' + grpBar('cloud-em') + '</div>' +
    '<label class="cloud-check"' + ((sh.mode || 'private') === 'private' ? ' hidden' : '') + '><input type="checkbox" id="cloud-ok"' + (sh.mode && sh.mode !== 'private' ? ' checked' : '') + '><span>我確認題目和圖片裡<b>沒有學生的臉、姓名或其他個人資料</b>，也沒有侵犯別人的著作權。</span></label>' +
    '<p class="cloud-note">別的老師只能「複製一份」去用，不會改到您的題庫。您之後修改題庫，分享出去的版本也會跟著更新。</p>' +
    '<fieldset class="cloud-modes"><legend>共同編輯（選填）</legend><label for="cloud-co">可以一起修改這份題庫的老師 Gmail（最多 ' + COLLAB_MAX + ' 位，用空白或逗號分開）</label>' +
      '<textarea id="cloud-co" rows="2" placeholder="例如：teacher.lin@gmail.com">' + esc(((s.collab && s.collab.editors) || []).join('\n')) + '</textarea>' + grpBar('cloud-co') +
      '<small class="cloud-note">共編老師登入後，「我的題庫」會出現同一份題庫，大家改的都是同一份。題庫裡的老師錄音只存在錄音的那台裝置。</small></fieldset>' +
    '<p class="cloud-msg" role="status"></p>' +
    '<div class="row-actions"><button class="btn" data-cloud="close">取消</button><button class="btn primary" data-cloud="share-save" data-id="' + esc(id) + '">儲存分享設定</button></div>');
  const b = box();
  b.addEventListener('change', e => {
    if(e.target.name !== 'cloud-mode') return;
    const v = e.target.value;
    b.querySelector('.cloud-emails').hidden = v !== 'people';
    b.querySelector('.cloud-check').hidden = v === 'private';
  });
  if(sh.mode && sh.mode !== 'private'){
    try{
      const d = await fs.getDoc(fs.doc(db, 'shared', shareId(id)));
      if(d.exists() && modal){ const x = d.data(); say(x.blocked ? '這份題庫被檢舉，管理者已經下架；如有疑問請聯絡管理者。' : x.hidden ? '這份題庫被檢舉，暫時隱藏，等管理者審核。' : '已經被複製 ' + (x.copies || 0) + ' 次。', x.hidden); }
    }catch(e){}
  }
}
function saveShare(id){
  const g = GH(), s = g.getStore().sets.find(x => x.id === id), b = box(); if(!s || !b) return;
  const mode = (b.querySelector('input[name="cloud-mode"]:checked') || {}).value || 'private';
  let emails = [];
  if(mode === 'people'){
    emails = normEmails(b.querySelector('#cloud-em').value);
    const bad = emails.filter(e => !emailOK(e));
    if(!emails.length){ say('請輸入至少一個 Gmail。', true); b.querySelector('#cloud-em').focus(); return; }
    if(bad.length){ say('這些信箱格式不對：' + bad.join('、'), true); b.querySelector('#cloud-em').focus(); return; }
    if(emails.includes(myEmail())) emails = emails.filter(e => e !== myEmail());
    if(!emails.length){ say('請輸入其他老師的 Gmail。', true); return; }
  }
  const co = normEmails((b.querySelector('#cloud-co') || {}).value || '').filter(e => e !== myEmail());
  const coBad = co.filter(e => !emailOK(e));
  if(coBad.length){ say('共同編輯的信箱格式不對：' + coBad.join('、'), true); return; }
  if(co.length > COLLAB_MAX){ say('共同編輯最多 ' + COLLAB_MAX + ' 位老師。', true); return; }
  if(co.length && bytes(JSON.stringify(s)) > MAX_BYTES){ say('這份題庫的圖片太多（超過約 1MB），沒辦法共編。', true); return; }
  if(co.length || isCollab(s)) makeCollab(s, co);
  if(mode !== 'private' && !b.querySelector('#cloud-ok').checked){ say('請先勾選確認沒有學生個資。', true); b.querySelector('#cloud-ok').focus(); return; }
  if(mode !== 'private' && bytes(JSON.stringify(s)) > MAX_BYTES){ say('這份題庫的圖片太多（超過約 1MB），沒辦法分享。可以先刪掉幾張照片。', true); return; }
  const link = !!(s.share && s.share.link);
  if(mode === 'private' && !link) delete s.share; else s.share = {mode, emails, link};
  g.save(); closeCloudModal(); g.render(); addShareButtons();
  g.setStatus(mode === 'private' ? '已改成私人，正在從雲端取消分享…' : '正在分享…');
}

/* 題庫廣場／別人分享給我／檢舉審核 */
let hub = {tab: 'plaza', items: [], kw: '', subj: '', grade: '', open: {}};
function openHub(tab){
  if(!db){
    const t = !configured ? '題庫廣場還沒設定。' : state === 'error' ? '現在連不上雲端，請確認網路後再試一次。' : '正在連線雲端，請稍等幾秒再按一次。';
    const g = GH(); if(g) g.setStatus(t, true);
    // 首頁沒有儲存狀態列，改用小視窗告訴老師
    openCloudModal('<h2>題庫廣場</h2><p>' + esc(t) + '</p><div class="row-actions"><button class="btn primary" data-cloud="close">知道了</button></div>');
    return;
  }
  if(!user && tab !== 'plaza') tab = 'plaza';
  if((tab === 'admin' || tab === 'admins') && !isAdmin) tab = 'plaza';
  hub.tab = tab; hub.items = []; hub.open = {}; hub.loading = true; hub.err = ''; hub.flash = null;
  openCloudModal('<div class="cloud-hub"></div>', true);
  paintHub(); loadHub();
}
async function loadHub(){
  const tab = hub.tab;
  try{
    let items = [];
    if(tab === 'plaza'){
      const snap = await fs.getDocs(fs.query(fs.collection(db, 'shared'), fs.where('visibility', '==', 'public'), fs.where('hidden', '==', false), fs.limit(500)));
      snap.forEach(d => items.push(Object.assign({id: d.id}, d.data())));
    }else if(tab === 'inbox'){
      const snap = await fs.getDocs(fs.collection(db, 'shareTo', myEmail(), 'items'));
      const list = []; snap.forEach(d => list.push(Object.assign({inboxId: d.id}, d.data())));
      for(const it of list){
        try{ const d = await fs.getDoc(fs.doc(db, 'shared', it.shareId)); items.push(d.exists() ? Object.assign({id: d.id, inboxId: it.inboxId}, d.data()) : Object.assign({id: it.shareId, gone: true}, it)); }
        catch(e){ items.push(Object.assign({id: it.shareId, gone: true}, it)); }
      }
    }else if(tab === 'admins'){
      const d = await fs.getDoc(fs.doc(db, 'config', 'admins'));
      hub.admins = d.exists() && Array.isArray(d.data().emails) ? d.data().emails : [];
    }else{
      const snap = await fs.getDocs(fs.query(fs.collection(db, 'shared'), fs.where('hidden', '==', true), fs.limit(200)));
      snap.forEach(d => items.push(Object.assign({id: d.id, why: []}, d.data())));
      const rs = await fs.getDocs(fs.collection(db, 'reports'));
      rs.forEach(d => { const r = d.data(), it = items.find(x => x.id === r.shareId); if(it) it.why.push(Object.assign({rid: d.id}, r)); });
      adminCount = items.filter(x => !x.blocked).length; paint();
    }
    items.sort((a, b) => (b.updatedAt || b.t || 0) - (a.updatedAt || a.t || 0));
    if(hub.tab === tab){ hub.items = items; hub.loading = false; paintHub(); }
  }catch(e){
    console.warn(e);
    if(hub.tab === tab){ hub.loading = false; hub.err = errTxt(e); paintHub(); }
  }
}
// 這份題庫能玩哪些遊戲（從題庫內容判斷，算一次就記住）
function hubGames(x){
  if(!x._games){ const g = GH(); let s = null; try{ s = JSON.parse(x.json || 'null'); }catch(e){}
    x._games = s && g && g.gameList ? g.gameList(s).map(a => a[0]) : []; }
  return x._games;
}
function hubMatch(x){
  if(hub.game && !hubGames(x).includes(hub.game)) return false;
  if(hub.subj && x.subject !== hub.subj) return false;
  if(hub.grade && x.grade !== hub.grade) return false;
  const kw = hub.kw.trim().toLowerCase();
  if(kw){ const hay = [x.name, x.subject, x.grade, x.ownerName].concat(x.tags || []).join(' ').toLowerCase(); if(!kw.split(/\s+/).every(w => hay.includes(w.replace(/^[#＃]/, '')))) return false; }
  return true;
}
function previewHTML(x){
  let s; try{ s = JSON.parse(x.json); }catch(e){ return ''; }
  const qs = (s.questions || []).map(q => String(q.text || '').trim()).filter(Boolean).slice(0, 8);
  return '<ol class="cloud-prev">' + (qs.length ? qs.map(t => '<li>' + esc(t) + '</li>').join('') : '<li>（這份題庫沒有選擇題，是其他遊戲的資料）</li>') + '</ol>';
}
function cardHTML(x){
  const mine = user && x.ownerUid === user.uid;
  const gn = hubGames(x).length;
  const meta = [x.subject, x.grade, x.qn ? x.qn + ' 題' : '', gn ? '可以玩 ' + gn + ' 種遊戲' : ''].filter(Boolean).map(esc).join('・');
  let acts = '';
  if(x.gone) acts = '<button class="btn small" data-cloud="inbox-del" data-id="' + esc(x.inboxId || '') + '">從清單移除</button>';
  else if(hub.tab === 'admin'){
    acts = '<button class="btn small secondary" data-cloud="hub-peek" data-id="' + esc(x.id) + '">' + (hub.open[x.id] ? '收起題目' : '看題目') + '</button>' +
      '<button class="btn small blue" data-cloud="adm-ok" data-id="' + esc(x.id) + '">恢復公開</button>' +
      (x.blocked ? '' : '<button class="btn small danger" data-cloud="adm-block" data-id="' + esc(x.id) + '">維持下架</button>');
  }else{
    acts = '<button class="btn small secondary" data-cloud="hub-peek" data-id="' + esc(x.id) + '">' + (hub.open[x.id] ? '收起題目' : '看題目') + '</button>' +
      '<button class="btn small blue" data-cloud="hub-copy" data-id="' + esc(x.id) + '">複製到我的題庫</button>' +
      (mine || !user ? '' : '<button class="btn small" data-cloud="hub-report" data-id="' + esc(x.id) + '">檢舉</button>') +
      (hub.tab === 'inbox' ? '<button class="btn small" data-cloud="inbox-del" data-id="' + esc(x.inboxId || '') + '">移除</button>' : '');
  }
  return '<article class="cloud-card">' +
    '<h3>' + esc(x.name || '未命名題庫') + (x.official ? '<span class="cloud-tag">範例</span>' : mine ? '<span class="cloud-tag">我分享的</span>' : '') + (x.blocked ? '<span class="cloud-tag">已下架</span>' : '') + '</h3>' +
    '<p class="cloud-meta">' + meta + '</p>' +
    '<p class="cloud-meta">作者：' + esc(x.ownerName || '老師') + (x.gone ? '　（作者已停止分享）' : '　被複製 ' + (x.copies || 0) + ' 次') + '</p>' +
    ((x.tags || []).length ? '<p class="cloud-meta">' + x.tags.map(t => '#' + esc(t)).join('　') + '</p>' : '') +
    (hub.tab === 'admin' ? '<p class="cloud-meta warn">檢舉 ' + (x.reports || 0) + ' 次：' + (x.why.length ? x.why.map(r => esc(r.reason) + (r.note ? '（' + esc(r.note) + '）' : '')).join('；') : '沒有紀錄') + '</p>' : '') +
    (hub.open[x.id] ? previewHTML(x) : '') +
    '<div class="cloud-acts">' + acts + '</div></article>';
}
function paintHub(){
  const el = modal && modal.querySelector('.cloud-hub'); if(!el) return;
  const g = GH(), tabs = [['plaza', '題庫廣場']].concat(user ? [['inbox', '別人分享給我']] : [], isAdmin ? [['admin', '檢舉審核'], ['admins', '管理員名單']] : []);
  if(hub.tab === 'admins') return paintAdmins(el, tabs);
  const list = hub.tab === 'admin' ? hub.items : hub.items.filter(hubMatch);
  const sel = (id, v, opts, all) => '<select id="' + id + '" data-cloudf="' + id + '"><option value="">' + all + '</option>' + opts.map(o => '<option' + (o === v ? ' selected' : '') + '>' + esc(o) + '</option>').join('') + '</select>';
  const empty = hub.tab === 'plaza' ? '題庫廣場還沒有題庫。在「我的題庫」按「分享」，選「公開到題庫廣場」，就會出現在這裡。' :
    hub.tab === 'inbox' ? '還沒有老師分享題庫給您。請對方在分享設定裡輸入您的 Gmail：' + esc(myEmail()) : '目前沒有被檢舉的題庫。';
  el.innerHTML =
    '<div class="cloud-hub-top"><h2>' + (hub.tab === 'plaza' ? '題庫廣場' : hub.tab === 'inbox' ? '別人分享給我' : '檢舉審核') + '</h2><button class="btn small" data-cloud="close">關閉</button></div>' +
    '<nav class="tabs" role="tablist">' + tabs.map(t => '<button class="tab" role="tab" data-cloud="hub-tab" data-tab="' + t[0] + '" aria-selected="' + (hub.tab === t[0]) + '">' + t[1] + '</button>').join('') + '</nav>' +
    (hub.tab !== 'admin' ? '<div class="cloud-find"><input type="search" id="cloud-kw" data-cloudf="kw" value="' + esc(hub.kw) + '" placeholder="搜尋題庫名稱、標籤或作者" aria-label="搜尋">' +
      '<select id="game" data-cloudf="game" aria-label="遊戲"><option value="">全部遊戲</option>' + (g.GAMES || []).map(a => '<option value="' + esc(a[0]) + '"' + (hub.game === a[0] ? ' selected' : '') + '>' + esc(a[1]) + '</option>').join('') + '</select>' +
      sel('subj', hub.subj, g.SUBJECTS.map(x => x[0]), '全部科目') + sel('grade', hub.grade, g.GRADES, '全部年級') + '</div>' : '') +
    '<p class="cloud-msg' + (hub.flash && hub.flash.warn ? ' warn' : '') + '" role="status">' + esc(hub.flash ? hub.flash.txt : '') + '</p>' +
    (hub.tab === 'admin' && isOwner ? '<div class="cloud-admin-tools"><p class="cloud-note">內建範例題庫放在題庫廣場，作者顯示「步步學」。網站新增範例後，按這裡更新。</p><button class="btn small secondary" data-cloud="adm-samples">發布／更新內建範例到題庫廣場</button></div>' : '') +
    (hub.loading ? '<p class="cloud-note">讀取中…</p>' : hub.err ? '<p class="cloud-note warn">' + esc(hub.err) + '</p>' :
      list.length ? '<div class="cloud-list">' + list.map(cardHTML).join('') + '</div>' :
      '<p class="cloud-note">' + (hub.items.length ? '沒有符合的題庫，請換一個關鍵字、遊戲、科目或年級。' : empty) + '</p>');
}
['input', 'change', 'compositionend'].forEach(ev => document.addEventListener(ev, e => {
  if(ev === 'change' && e.target && e.target.tagName !== 'SELECT') return;
  if(e.isComposing) return; // 注音輸入選字中先不重畫
  const k = e.target && e.target.dataset && e.target.dataset.cloudf; if(!k || !modal) return;
  if(k === 'kw') hub.kw = e.target.value; else if(k === 'game') hub.game = e.target.value; else if(k === 'subj') hub.subj = e.target.value; else if(k === 'grade') hub.grade = e.target.value;
  const pos = k === 'kw' ? e.target.selectionStart : null;
  paintHub();
  const f = modal.querySelector('[data-cloudf="' + k + '"]'); if(f){ f.focus(); if(pos != null) try{ f.setSelectionRange(pos, pos); }catch(e){} }
}));

async function copyShared(id){
  const g = GH(), x = hub.items.find(i => i.id === id); if(!x) return;
  let s; try{ s = JSON.parse(x.json); }catch(e){ say('這份題庫的資料有問題，無法複製。', true); return; }
  s.id = g.uid(); delete s.share; s.sample = false;
  s.from = {author: x.ownerName || '', shareId: x.id};
  g.getStore().sets.push(s); g.save();
  say('已複製到「我的題庫」：' + (s.name || '題庫') + '。關閉這個視窗就能看到、修改或讓學生玩。');
  if(user) try{ await fs.updateDoc(fs.doc(db, 'shared', x.id), {copies: fs.increment(1)}); x.copies = (x.copies || 0) + 1; }catch(e){}
  if(g.screen() !== 'play') g.render();
}
function openReport(id){
  const x = hub.items.find(i => i.id === id); if(!x) return;
  const back = hub.tab;
  hub.flash = null;
  const reasons = ['內容不適合學生', '有學生的臉、姓名或個資', '侵犯著作權', '題目或答案錯誤很多', '其他'];
  openCloudModal('<h2>檢舉「' + esc(x.name || '題庫') + '」</h2>' +
    '<fieldset class="cloud-modes"><legend>請選擇原因</legend>' + reasons.map((r, i) => '<label class="cloud-opt"><input type="radio" name="cloud-why" value="' + esc(r) + '"' + (i ? '' : ' checked') + '><span><b>' + esc(r) + '</b></span></label>').join('') + '</fieldset>' +
    '<label for="cloud-note">補充說明（選填）</label><textarea id="cloud-note" rows="2" maxlength="200"></textarea>' +
    '<p class="cloud-note">送出後，這份題庫會先從題庫廣場隱藏，等管理者審核。</p><p class="cloud-msg" role="status"></p>' +
    '<div class="row-actions"><button class="btn" data-cloud="report-cancel" data-tab="' + back + '">取消</button><button class="btn primary" data-cloud="report-send" data-id="' + esc(id) + '" data-tab="' + back + '">送出檢舉</button></div>');
  hub.reportItem = x;
}
async function sendReport(id, back){
  const b = box(), x = hub.reportItem; if(!b || !x) return;
  const reason = (b.querySelector('input[name="cloud-why"]:checked') || {}).value || '其他';
  const note = String(b.querySelector('#cloud-note').value || '').trim().slice(0, 200);
  say('送出中…');
  try{
    await fs.addDoc(fs.collection(db, 'reports'), {shareId: id, name: x.name || '', reason, note, reporterUid: user.uid, t: Date.now()});
    await fs.updateDoc(fs.doc(db, 'shared', id), {reports: fs.increment(1), hidden: true});
    openHub(back); say('謝謝您，已送出檢舉。');
  }catch(e){ say(errTxt(e), true); }
}
async function adminAct(id, ok){
  say('處理中…');
  try{
    const x = hub.items.find(i => i.id === id);
    if(ok) await fs.updateDoc(fs.doc(db, 'shared', id), {hidden: false, reports: 0, blocked: fs.deleteField()});
    else await fs.updateDoc(fs.doc(db, 'shared', id), {blocked: true});
    if(x) for(const r of x.why) await fs.deleteDoc(fs.doc(db, 'reports', r.rid)).catch(() => {});
    loadHub(); say(ok ? '已恢復公開。' : '已維持下架，作者不能自己重新公開。');
  }catch(e){ say(errTxt(e), true); }
}

// 管理者：把內建範例發布成公開題庫（編號固定，重按只會更新，不會重複）
async function publishSamples(){
  const g = GH(); if(!isOwner || !g) return;
  const list = g.freshSamples(), now = Date.now();
  let n = 0;
  say('發布中…（共 ' + list.length + ' 份）');
  try{
    // 主管理員有好幾位時，內建範例只放在第一位發布的人名下，避免題庫廣場出現兩份
    const ex = await fs.getDocs(fs.query(fs.collection(db, 'shared'), fs.where('official', '==', true), fs.limit(50)));
    if(ex.docs.some(d => d.data().ownerUid !== user.uid)){ say('內建範例已經由另一位主管理員發布過了，請由那位主管理員按這個按鈕更新。', true); return; }
    for(const s of list){
      const setId = 'sx-' + hash(s.name).replace(/[^a-z0-9]/g, '');
      const copy = JSON.parse(JSON.stringify(s)); copy.sample = false;
      const j = JSON.stringify(copy);
      const c = {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', tags: Array.isArray(s.tags) ? s.tags : [],
        qn: Array.isArray(s.questions) ? s.questions.length : 0, ownerUid: user.uid, ownerName: '步步學', official: true,
        setId, visibility: 'public', updatedAt: now - n};
      const ref = fs.doc(db, 'shared', user.uid + '_' + setId), cur = await fs.getDoc(ref);
      if(cur.exists()) await fs.updateDoc(ref, c); else await fs.setDoc(ref, Object.assign({}, c, {hidden: false, reports: 0, copies: 0}));
      n++; if(n % 10 === 0) say('發布中…' + n + '／' + list.length);
    }
    say('已發布 ' + n + ' 份內建範例到題庫廣場。');
  }catch(e){ console.warn(e); say(errTxt(e) + '（已完成 ' + n + ' 份）', true); }
}
/* 管理員名單：主管理員可以新增、移除；其他管理員只能看 */
function paintAdmins(el, tabs){
  const list = hub.admins || [];
  el.innerHTML =
    '<div class="cloud-hub-top"><h2>管理員名單</h2><button class="btn small" data-cloud="close">關閉</button></div>' +
    '<nav class="tabs" role="tablist">' + tabs.map(t => '<button class="tab" role="tab" data-cloud="hub-tab" data-tab="' + t[0] + '" aria-selected="' + (hub.tab === t[0]) + '">' + t[1] + '</button>').join('') + '</nav>' +
    '<p class="cloud-note">管理員可以審核檢舉：恢復公開或下架任何公開題庫。請只加入信任的老師。' + (isOwner ? '' : '只有主管理員可以新增或移除管理員。') + '</p>' +
    '<p class="cloud-msg' + (hub.flash && hub.flash.warn ? ' warn' : '') + '" role="status">' + esc(hub.flash ? hub.flash.txt : '') + '</p>' +
    (hub.loading ? '<p class="cloud-note">讀取中…</p>' : hub.err ? '<p class="cloud-note warn">' + esc(hub.err) + '</p>' :
    '<ul class="cloud-admins">' +
      '<li><span><b>主管理員</b>' + (isOwner ? '　' + esc(myEmail()) + '（您）' : '') + '</span><span class="cloud-tag">寫在安全規則裡，不能在這裡移除</span></li>' +
      list.map(e => '<li><span>' + esc(e) + (e === myEmail() ? '（您）' : '') + '</span>' + (isOwner ? '<button class="btn small danger" data-cloud="adm-del" data-email="' + esc(e) + '" aria-label="移除管理員 ' + esc(e) + '">移除</button>' : '') + '</li>').join('') +
    '</ul>' + (list.length ? '' : '<p class="cloud-note">目前只有主管理員。</p>') +
    (isOwner ? '<div class="cloud-find cloud-add"><input type="email" id="cloud-admin-in" placeholder="輸入要加入的老師 Gmail" aria-label="新增管理員的 Gmail" autocomplete="off"><button class="btn small blue" data-cloud="adm-add">＋ 新增管理員</button></div>' : ''));
}
async function saveAdmins(list, okTxt){
  try{
    await fs.setDoc(fs.doc(db, 'config', 'admins'), {emails: list, updatedAt: Date.now()});
    hub.admins = list; say(okTxt); paintHub();
  }catch(e){ say(errTxt(e), true); }
}
function addAdmin(){
  const f = modal && modal.querySelector('#cloud-admin-in'); if(!f) return;
  const e = String(f.value || '').trim().toLowerCase();
  if(!emailOK(e)){ say('請輸入正確的 Gmail。', true); f.focus(); return; }
  if(e === myEmail()){ say('您已經是主管理員了。', true); return; }
  const list = hub.admins || [];
  if(list.includes(e)){ say('這位老師已經是管理員了。', true); return; }
  if(list.length >= 50){ say('管理員最多 50 位。', true); return; }
  saveAdmins(list.concat(e), '已新增管理員：' + e + '。對方重新整理網頁後，就會看到「檢舉審核」。');
}
document.addEventListener('keydown', e => { if(e.key === 'Enter' && !e.isComposing && e.target && e.target.id === 'cloud-admin-in'){ e.preventDefault(); addAdmin(); } });


/* ================= 共編題庫 =================
   作者在「分享」裡加入其他老師的 Gmail（最多 20 位），題庫就搬到 collab/{作者編號_題庫編號}，
   每位老師的「我的題庫」都有同一份（本機編號 cb-{共編編號}），誰改了，別人下次同步就會看到。
   兩個人同時改同一份時，兩份都保留（自己的另存一份「這台裝置的版本」）。 */
const COLLAB_MAX = 20;
const isCollab = s => !!(s && s.collab && s.collab.id && /^cb-/.test(s.id));
const collabBody = s => { const c = JSON.parse(JSON.stringify(s)); delete c.collab; delete c.share; delete c.sample; return c; };
async function syncCollab(full, store, meta, now){
  let changed = false;
  meta.collab = meta.collab || {};
  const uid = user.uid, mine = id => store.sets.find(x => x.id === 'cb-' + id);
  if(full){
    const docs = {};
    try{
      const [a, b] = await Promise.all([
        fs.getDocs(fs.query(fs.collection(db, 'collab'), fs.where('ownerUid', '==', uid))),
        fs.getDocs(fs.query(fs.collection(db, 'collab'), fs.where('editors', 'array-contains', myEmail())))]);
      a.forEach(d => { docs[d.id] = d.data(); }); b.forEach(d => { docs[d.id] = d.data(); });
    }catch(e){ return false; }
    for(const cid in docs){
      const c = docs[cid], l = mine(cid), m = meta.collab[cid];
      let cs; try{ cs = JSON.parse(c.json); }catch(e){ continue; }
      const info = {id: cid, owner: c.ownerUid === uid, ownerName: c.ownerName || '', editors: c.editors || [], by: c.updatedByName || ''};
      if(!l){
        if(m && m.left) continue; // 自己退出或刪掉的，不再抓回來
        cs.id = 'cb-' + cid; cs.collab = info; store.sets.push(cs); meta.collab[cid] = {h: hash(c.json), at: c.updatedAt || 0}; changed = true; continue;
      }
      l.collab = Object.assign({}, l.collab, info);
      const lj = JSON.stringify(collabBody(l));
      if(hash(lj) === hash(c.json)){ meta.collab[cid] = {h: hash(c.json), at: c.updatedAt || 0}; continue; }
      const localEdited = !m || m.h !== hash(lj), cloudNewer = !m || (c.updatedAt || 0) > (m.at || 0);
      if(!cloudNewer) continue; // 這台比較新，下面會上傳
      if(localEdited && m){
        const copy = JSON.parse(lj); copy.id = 'c' + now.toString(36) + Math.random().toString(36).slice(2, 6); copy.name = (copy.name || '題庫') + '（這台裝置的版本）';
        store.sets.push(copy); msg = '有共編題庫兩邊同時改過，已兩份都保留。';
      }
      Object.keys(l).forEach(k => { if(k !== 'id' && k !== 'collab') delete l[k]; }); Object.assign(l, cs, {id: l.id, collab: l.collab});
      meta.collab[cid] = {h: hash(c.json), at: c.updatedAt || 0}; changed = true;
    }
    // 雲端已經沒有（作者刪掉，或把我從名單拿掉）：從我的題庫移到最近刪除
    store.sets.filter(x => isCollab(x) && !docs[x.collab.id] && meta.collab[x.collab.id] && !meta.collab[x.collab.id].pending).forEach(x => {
      const g = GH(); if(g.toTrash){ const t = JSON.parse(JSON.stringify(x)); delete t.collab; t.id = 'r' + now.toString(36); g.toTrash(t); }
      store.sets = store.sets.filter(y => y !== x); delete meta.collab[x.collab.id]; changed = true;
    });
  }
  // 上傳這台改過的共編題庫
  for(const s of store.sets.filter(isCollab)){
    const cid = s.collab.id, j = JSON.stringify(collabBody(s)), h = hash(j), m = meta.collab[cid] || {};
    const editors = s.collab.owner ? (s.collab.editors || []) : null;
    const edH = editors ? hash(JSON.stringify(editors)) : '';
    if(m.h === h && (!editors || m.ed === edH)) continue;
    if(bytes(j) > MAX_BYTES){ msg = '「' + (s.name || '共編題庫') + '」圖片太多，沒辦法共編。'; continue; }
    const ref = fs.doc(db, 'collab', cid), cur = await fs.getDoc(ref);
    if(cur.exists() && (cur.data().updatedAt || 0) > (m.at || 0) && m.h !== undefined && m.h !== hash(cur.data().json)){ again = true; meta.loaded = 0; continue; } // 別人剛改過：下次完整同步時合併
    const body = {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', updatedAt: now, updatedBy: uid, updatedByName: user.displayName || '老師'};
    if(!cur.exists()){ if(!s.collab.owner) continue; await fs.setDoc(ref, Object.assign(body, {ownerUid: uid, ownerName: user.displayName || '老師', editors: editors || []})); }
    else await fs.updateDoc(ref, editors ? Object.assign(body, {editors}) : body);
    meta.collab[cid] = {h, at: now, ed: edH};
    if(s.collab.owner) await publish(s, meta, now);
  }
  // 這台刪掉的共編題庫：作者刪掉＝整份刪除；共編老師刪掉＝退出共編
  for(const cid in meta.collab){
    if(meta.collab[cid].left || mine(cid)) continue;
    try{
      const ref = fs.doc(db, 'collab', cid), cur = await fs.getDoc(ref);
      if(cur.exists()){
        const c = cur.data();
        if(c.ownerUid === uid) await fs.deleteDoc(ref);
        else await fs.updateDoc(ref, {editors: (c.editors || []).filter(e => e !== myEmail()), updatedAt: c.updatedAt || now});
      }
    }catch(e){}
    meta.collab[cid] = {left: true};
  }
  return changed;
}
// 作者把自己的題庫改成共編：換成 cb- 編號（原本的雲端備份會標記刪除），之後存在 collab/
function makeCollab(s, editors){
  const g = GH(), store = g.getStore();
  if(isCollab(s)){ s.collab.editors = editors; return s; }
  const cid = user.uid + '_' + s.id;
  const meta = getMeta(); meta.collab = meta.collab || {}; meta.collab[cid] = {pending: true}; putMeta(meta);
  s.id = 'cb-' + cid; s.collab = {id: cid, owner: true, ownerName: user.displayName || '', editors};
  return s;
}

/* ================= 開給學生：連結與 QR code =================
   老師按「開給學生」→ 題庫在雲端多一份「知道連結就能玩」的副本（shared，visibility 'link' 或 link:true），
   學生的平板掃 QR code 打開 ?play=分享編號&g=遊戲，不用登入就直接玩（index.html 的學生模式）。 */
async function loadKiosk(){
  const g = GH(), pid = g && g.packId && g.packId();
  if(pid){ loadPack(pid); return; }
  const id = g && g.kioskId && g.kioskId(); if(!id) return;
  try{
    const d = await fs.getDoc(fs.doc(db, 'shared', id));
    if(!d.exists()){ g.kioskLoaded(null, 'gone'); return; }
    const x = d.data(); let set = null; try{ set = JSON.parse(x.json); }catch(e){}
    g.kioskLoaded(x.hidden ? null : set, 'gone');
  }catch(e){ g.kioskLoaded(null, navigator.onLine ? 'gone' : 'offline'); }
}
let qrLoading = null;
function loadQR(){
  if(window.qrcode) return Promise.resolve();
  if(qrLoading) return qrLoading;
  qrLoading = new Promise((res, rej) => { const sc = document.createElement('script'); sc.src = 'lib/qrcode.js'; sc.onload = () => res(); sc.onerror = () => { qrLoading = null; rej(new Error('qr')); }; document.head.appendChild(sc); });
  return qrLoading;
}
const kidState = {id: null, game: 'random'};
const kidURL = (id, game) => location.origin + location.pathname.replace(/index\.html$/, '') + '?play=' + encodeURIComponent(shareId(id)) + '&g=' + encodeURIComponent(game);
async function openKid(id){
  const g = GH(), s = g.getStore().sets.find(x => x.id === id); if(!s) return;
  kidState.id = id;
  const games = g.gameList(s), has = s.share && s.share.link;
  if(kidState.game !== 'random' && !games.some(x => x[0] === kidState.game)) kidState.game = 'random';
  if(!g.randomOK(s) && kidState.game === 'random' && games.length) kidState.game = games[0][0];
  const opt = (v, t) => '<button class="kid-g" data-cloud="kid-game" data-v="' + esc(v) + '" aria-pressed="' + (kidState.game === v) + '"><span class="kid-ico">' + (v === 'random' ? g.DICE_ICON : g.gameSvg(v)) + '</span>' + esc(t) + '</button>';
  const url = kidURL(id, kidState.game);
  openCloudModal('<h2>開給學生：「' + esc(s.name || '題庫') + '」</h2>' +
    (has ? '' : '<p>學生用平板或電腦打開連結（或掃 QR code）就直接玩這份題庫，不用登入，也看不到老師專區。</p>') +
    '<fieldset class="kid-games"><legend>要玩哪個遊戲？</legend>' + (g.randomOK(s) ? opt('random', '隨機遊戲') : '') + games.map(x => opt(x[0], x[1])).join('') + '</fieldset>' +
    (has ? '<div class="kid-out"><div class="kid-qr" id="kid-qr" aria-label="QR code"></div><div class="kid-side"><label for="kid-url">連結</label><input id="kid-url" type="text" readonly value="' + esc(url) + '">' +
        '<div class="row-actions"><button class="btn primary" data-cloud="kid-copy">複製連結</button><button class="btn secondary" data-cloud="kid-open">打開試試</button><button class="btn secondary" data-cloud="kid-save">下載 QR code</button></div>' +
        '<p class="cloud-note">題庫修改後，學生打開連結就是新的內容。作答紀錄只存在學生的那台裝置；老師錄音不會跟著過去。</p>' +
        (packsUsing(id).length ? '<p class="cloud-note">這份題庫也在學生題組「' + esc(packsUsing(id).map(p => p.name || '題組').join('」「')) + '」裡，停止學生連結後，題組裡的這個活動會打不開。</p>' : '') +
        '<button class="btn small danger" data-cloud="kid-stop">停止學生連結</button></div></div>'
      : '<label class="cloud-check"><input type="checkbox" id="kid-ok"><span>我確認題目和圖片裡<b>沒有學生的臉、姓名或其他個人資料</b>。知道連結的人都能玩這份題庫，但不會出現在題庫廣場。</span></label>' +
        '<div class="row-actions"><button class="btn" data-cloud="close">取消</button><button class="btn primary" data-cloud="kid-make">產生學生連結</button></div>') +
    '<p class="cloud-msg" role="status"></p>' +
    (has ? '<div class="row-actions"><button class="btn" data-cloud="close">關閉</button></div>' : ''), true);
  if(has){
    try{ await loadQR(); const el = document.getElementById('kid-qr'); if(el){ const q = window.qrcode(0, 'M'); q.addData(url); q.make(); el.innerHTML = q.createSvgTag({cellSize: 6, margin: 2, scalable: true}); } }
    catch(e){ const el = document.getElementById('kid-qr'); if(el) el.textContent = 'QR code 載入失敗，請用上面的連結。'; }
  }
}
async function makeKid(on){
  const g = GH(), s = g.getStore().sets.find(x => x.id === kidState.id), b = box(); if(!s) return;
  if(on){
    if(!b.querySelector('#kid-ok').checked){ say('請先勾選確認沒有學生個資。', true); return; }
    if(bytes(JSON.stringify(s)) > MAX_BYTES){ say('這份題庫的圖片太多（超過約 1MB），沒辦法開給學生。可以先刪掉幾張照片。', true); return; }
    s.share = Object.assign({mode: 'private', emails: []}, s.share || {}, {link: true}); delete s.share.viaPack;
  } else {
    if(s.share){ s.share.link = false; if(s.share.mode === 'private' || !s.share.mode) delete s.share; }
  }
  g.save(); say(on ? '正在上傳…' : '正在停止…');
  await syncNow(false);
  addShareButtons();
  if(state === 'error'){ say(msg || '上傳沒有成功，請稍後再試。', true); return; }
  if(on) openKid(kidState.id); else { closeCloudModal(); g.setStatus('已停止學生連結，舊的連結打不開了。'); }
}
function kidClick(a, b){
  const g = GH();
  if(a === 'kid') openKid(b.dataset.id);
  else if(a === 'kid-game'){ kidState.game = b.dataset.v; openKid(kidState.id); }
  else if(a === 'kid-make') makeKid(true);
  else if(a === 'kid-stop') makeKid(false);
  else if(a === 'kid-open') window.open(kidURL(kidState.id, kidState.game), '_blank', 'noopener');
  else if(a === 'kid-copy'){ const u = kidURL(kidState.id, kidState.game); (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(() => say('已複製連結。'), () => { const i = document.getElementById('kid-url'); if(i){ i.select(); try{ document.execCommand('copy'); say('已複製連結。'); }catch(e){ say('請手動複製上面的連結。', true); } } }); }
  else if(a === 'kid-save'){
    const el = document.querySelector('#kid-qr svg'); if(!el) return;
    const s = g.getStore().sets.find(x => x.id === kidState.id);
    const blob = new Blob([el.outerHTML], {type: 'image/svg+xml'}), u = URL.createObjectURL(blob), x = document.createElement('a');
    x.href = u; x.download = 'QR_' + String((s && s.name) || '題庫').replace(/[\\/:*?"<>|]/g, '') + '.svg'; document.body.appendChild(x); x.click(); x.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000);
  }
  else return false;
  return true;
}

/* ================= 學生題組：好幾個「題庫＋遊戲」共用一個學生連結 =================
   老師在「我的題庫」上方按「學生題組」→ 新增題組（例如「星期一的作業」），加入幾個活動（一份題庫配一種遊戲），
   選「一個一個完成」或「自己選順序」，再按「學生連結」產生一個連結與 QR code。
   資料：題組清單存在 teachers/{uid}/meta/packs（換裝置也在）；開了學生連結的題組在 packs/{uid_題組編號}，
   只放活動清單（每個活動指向 shared/ 裡那份題庫的學生連結副本），所以題庫改了，學生打開就是新的。
   題組裡的題庫會自動開成學生連結（share.viaPack 記得是題組開的，題組停止或刪除時一起關掉）。
   use: 'class' 預留給之後的「在家練習」；目前完成進度只記在學生的裝置，不回傳。 */
const PACK_MAX = 30, PACK_ITEMS = 12;
const packList = () => ((GH() && GH().getStore().packs) || []).filter(x => !x.del);
const packDocId = id => user.uid + '_' + id;
const packURL = id => location.origin + location.pathname.replace(/index\.html$/, '') + '?pack=' + encodeURIComponent(packDocId(id));
const packsUsing = setId => packList().filter(p => p.link && (p.items || []).some(it => it.setId === setId));
const pk = {id: null, draft: null, pick: '', err: ''};
const setOf = id => GH().getStore().sets.find(s => s.id === id);
// 可以放進題組的題庫：不是共編題庫、不超過約 1MB、至少能玩一種遊戲
const packable = s => !isCollab(s) && GH().gameList(s).length > 0 && bytes(JSON.stringify(s)) <= MAX_BYTES;
const gameTxt = v => v === 'random' ? '隨機遊戲' : GH().gameName(v);
const gameIco = v => v === 'random' ? GH().DICE_ICON : GH().gameSvg(v);

// 上傳開了學生連結的題組；停止或刪除的題組從雲端移除。規則還沒更新時不影響其他同步。
async function publishPacks(store, meta, now){
  meta.packs = meta.packs || {};
  pk.err = '';
  for(const p of store.packs || []){
    try{
      const ref = fs.doc(db, 'packs', packDocId(p.id));
      if(p.del || !p.link){
        if(meta.packs[p.id] && meta.packs[p.id] !== 'off'){ await fs.deleteDoc(ref).catch(() => {}); }
        if(p.del || meta.packs[p.id]) meta.packs[p.id] = 'off';
        continue;
      }
      const items = (p.items || []).map(it => { const s = setOf(it.setId); return s ? {sid: shareId(s.id), game: it.game, name: s.name || ''} : null; }).filter(Boolean).slice(0, PACK_ITEMS);
      const c = {ownerUid: user.uid, ownerName: user.displayName || '老師', name: p.name || '題組', order: p.order === 'free' ? 'free' : 'seq', use: 'class', items};
      const h = hash(JSON.stringify(c));
      if(meta.packs[p.id] === h) continue;
      await fs.setDoc(ref, Object.assign(c, {updatedAt: now}));
      meta.packs[p.id] = h;
    }catch(e){
      console.warn('題組上傳失敗', e);
      pk.err = e && e.code === 'permission-denied' ? '學生題組的連結還沒辦法上傳：請先到 Firebase 主控台貼上新的安全規則（有 packs 的那一版）。' : '學生題組的連結還沒上傳成功，稍後會再試。';
    }
  }
}
// 學生打開 ?pack=：讀題組，再讀每個活動的題庫
async function loadPack(pid){
  const g = GH();
  try{
    const d = await fs.getDoc(fs.doc(db, 'packs', pid));
    if(!d.exists()){ g.packLoaded(null, null, 'gone'); return; }
    const x = d.data(), items = Array.isArray(x.items) ? x.items.filter(it => it && typeof it.sid === 'string').slice(0, PACK_ITEMS) : [], sets = {};
    await Promise.all(items.map(async it => {
      try{
        const s = await fs.getDoc(fs.doc(db, 'shared', it.sid));
        if(!s.exists() || s.data().hidden){ sets[it.sid] = null; return; }
        sets[it.sid] = JSON.parse(s.data().json);
      }catch(e){ if(e && e.code === 'permission-denied') sets[it.sid] = null; }
    }));
    g.packLoaded({name: x.name || '題組', order: x.order === 'free' ? 'free' : 'seq', use: x.use || 'class', items}, sets);
  }catch(e){ g.packLoaded(null, null, navigator.onLine ? 'gone' : 'offline'); }
}
// 題組要用的題庫都打開學生連結；沒有題組在用、而且是題組打開的，就關掉
function linkPackSets(p){
  (p.items || []).forEach(it => { const s = setOf(it.setId); if(!s || (s.share && s.share.link)) return;
    s.share = Object.assign({mode: 'private', emails: []}, s.share || {}, {link: true, viaPack: true}); });
}
function unlinkUnused(){
  GH().getStore().sets.forEach(s => {
    if(!s.share || !s.share.viaPack || !s.share.link || packsUsing(s.id).length) return;
    s.share.link = false; delete s.share.viaPack;
    if(s.share.mode === 'private' || !s.share.mode) delete s.share;
  });
}

function openPacks(flash){
  const list = packList();
  const row = p => {
    const n = (p.items || []).length, miss = (p.items || []).filter(it => !setOf(it.setId)).length;
    return '<li><span><b>' + esc(p.name || '題組') + '</b>' +
      '<small class="cloud-note">' + n + ' 個活動・' + (p.order === 'free' ? '自己選順序' : '一個一個完成') + (p.link ? '・已有學生連結' : '') + (miss ? '・有 ' + miss + ' 份題庫已經刪掉' : '') + '</small>' +
      '<span class="pk-icons" aria-hidden="true">' + (p.items || []).map(it => '<span class="kid-ico">' + gameIco(it.game) + '</span>').join('') + '</span></span>' +
      '<span class="row-actions"><button class="btn small primary" data-cloud="pk-link" data-pid="' + esc(p.id) + '">' + (p.link ? '學生連結' : '開給學生') + '</button>' +
      '<button class="btn small secondary" data-cloud="pk-edit" data-pid="' + esc(p.id) + '" aria-label="編輯題組 ' + esc(p.name || '') + '">編輯</button>' +
      '<button class="btn small danger" data-cloud="pk-del" data-pid="' + esc(p.id) + '" aria-label="刪除題組 ' + esc(p.name || '') + '">刪除</button></span></li>';
  };
  openCloudModal('<h2>學生題組</h2>' +
    '<p>把好幾個「題庫＋遊戲」打包成一份作業，學生用<b>同一個連結或 QR code</b> 一個一個玩完。</p>' +
    (pk.err ? '<p class="cloud-msg warn">' + esc(pk.err) + '</p>' : '') +
    (list.length ? '<ul class="cloud-admins pk-list">' + list.map(row).join('') + '</ul>' : '<p class="cloud-note">還沒有題組。</p>') +
    '<p class="cloud-msg" role="status">' + esc(flash || '') + '</p>' +
    '<div class="row-actions"><button class="btn" data-cloud="close">關閉</button>' + (list.length < PACK_MAX ? '<button class="btn primary" data-cloud="pk-new">＋ 新增題組</button>' : '') + '</div>', true);
}
function readPackName(){ const i = document.getElementById('pk-name'); if(i && pk.draft) pk.draft.name = i.value.slice(0, 40); }
function paintPackEdit(focusSel){
  const g = GH(), d = pk.draft, sets = g.getStore().sets, ok = sets.filter(packable), skip = sets.length - ok.length;
  const items = d.items, full = items.length >= PACK_ITEMS;
  const ps = pk.pick && setOf(pk.pick);
  const item = (it, i) => { const s = setOf(it.setId);
    return '<li class="pk-item"><span class="kid-ico">' + gameIco(it.game) + '</span><span class="pk-txt"><b>' + (i + 1) + '. ' + esc(s ? s.name || '未命名' : '（這份題庫已經刪掉了）') + '</b><small>' + esc(gameTxt(it.game)) + '</small></span>' +
      '<span class="row-actions"><button class="btn small" data-cloud="pk-up" data-i="' + i + '"' + (i ? '' : ' disabled') + ' aria-label="第 ' + (i + 1) + ' 個往上移">上移</button>' +
      '<button class="btn small" data-cloud="pk-down" data-i="' + i + '"' + (i < items.length - 1 ? '' : ' disabled') + ' aria-label="第 ' + (i + 1) + ' 個往下移">下移</button>' +
      '<button class="btn small danger" data-cloud="pk-rm" data-i="' + i + '" aria-label="移除第 ' + (i + 1) + ' 個">移除</button></span></li>'; };
  const ord = (v, t, sub) => '<button class="kid-g pk-ord" data-cloud="pk-order" data-v="' + v + '" aria-pressed="' + (d.order === v) + '"><span><b>' + t + '</b><small>' + sub + '</small></span></button>';
  openCloudModal('<h2>' + (packList().some(p => p.id === d.id) ? '編輯題組' : '新增題組') + '</h2>' +
    '<label for="pk-name">題組名稱</label><input id="pk-name" type="text" maxlength="40" placeholder="例如：星期一的作業" value="' + esc(d.name || '') + '">' +
    '<fieldset class="kid-games"><legend>怎麼玩？</legend>' + ord('seq', '一個一個完成', '完成前一個才能玩下一個') + ord('free', '自己選順序', '學生自己選要先玩哪一個') + '</fieldset>' +
    '<h3>活動（' + items.length + '／' + PACK_ITEMS + '）</h3>' +
    (items.length ? '<ol class="pk-items">' + items.map(item).join('') + '</ol>' : '<p class="cloud-note">還沒有活動。請在下面選題庫和遊戲。</p>') +
    (full ? '<p class="cloud-note">一個題組最多 ' + PACK_ITEMS + ' 個活動。</p>' :
      '<div class="pk-add"><label for="pk-set">加入活動：先選題庫</label><select id="pk-set"><option value="">請選題庫</option>' +
        ok.map(s => '<option value="' + esc(s.id) + '"' + (s.id === pk.pick ? ' selected' : '') + '>' + esc((s.name || '未命名') + (s.subject ? '（' + s.subject + '）' : '')) + '</option>').join('') + '</select>' +
        (ps ? '<fieldset class="kid-games"><legend>再選遊戲（按一下就加入）</legend>' + (g.randomOK(ps) ? '<button class="kid-g" data-cloud="pk-add" data-v="random"><span class="kid-ico">' + g.DICE_ICON + '</span>隨機遊戲</button>' : '') +
          g.gameList(ps).map(x => '<button class="kid-g" data-cloud="pk-add" data-v="' + esc(x[0]) + '"><span class="kid-ico">' + g.gameSvg(x[0]) + '</span>' + esc(x[1]) + '</button>').join('') + '</fieldset>' : '') +
        (skip ? '<p class="cloud-note">共編題庫、圖片超過約 1MB 或還不能玩的題庫，不能放進題組。</p>' : '') + '</div>') +
    '<p class="cloud-msg" role="status"></p>' +
    '<div class="row-actions"><button class="btn" data-cloud="packs">取消</button><button class="btn primary" data-cloud="pk-save">儲存題組</button></div>', true);
  const f = focusSel && box() && box().querySelector(focusSel); if(f) try{ f.focus({preventScroll: true}); }catch(e){}
}
function openPackEdit(id){
  const p = id && packList().find(x => x.id === id);
  pk.draft = p ? JSON.parse(JSON.stringify(p)) : {id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name: '', order: 'seq', items: []};
  pk.pick = ''; paintPackEdit('#pk-name');
}
async function savePack(){
  readPackName();
  const g = GH(), st = g.getStore(), d = pk.draft;
  d.name = String(d.name || '').trim();
  if(!d.name){ say('請填題組名稱。', true); const i = document.getElementById('pk-name'); if(i) i.focus(); return; }
  if(!d.items.length){ say('請至少加入一個活動。', true); return; }
  st.packs = st.packs || [];
  const cur = st.packs.find(x => x.id === d.id);
  d.at = Date.now();
  if(cur) Object.assign(cur, d); else st.packs.push(d);
  const p = cur || d;
  if(p.link) linkPackSets(p);
  unlinkUnused();
  g.save(); say('正在儲存…');
  await syncNow(false);
  openPacks(p.link ? '已儲存。學生打開原本的連結就是新的內容。' : '已儲存「' + p.name + '」。按「開給學生」就能產生連結。');
}
async function delPack(btn){
  if(btn.dataset.armed !== '1'){ btn.dataset.armed = '1'; btn.textContent = '確定刪除？'; return; }
  const g = GH(), st = g.getStore(), p = (st.packs || []).find(x => x.id === btn.dataset.pid); if(!p) return;
  const name = p.name || '題組';
  Object.keys(p).forEach(k => { if(k !== 'id') delete p[k]; });
  p.del = true; p.at = Date.now();
  unlinkUnused(); g.save();
  await syncNow(false);
  openPacks('已刪除「' + name + '」，舊的學生連結打不開了。');
}
async function openPackLink(id){
  const p = packList().find(x => x.id === id); if(!p) return;
  pk.id = id;
  const n = new Set((p.items || []).filter(it => setOf(it.setId)).map(it => it.setId)).size;
  const url = packURL(id);
  openCloudModal('<h2>開給學生：「' + esc(p.name || '題組') + '」</h2>' +
    '<ol class="pk-items pk-mini">' + (p.items || []).map(it => { const s = setOf(it.setId); return '<li class="pk-item"><span class="kid-ico">' + gameIco(it.game) + '</span><span class="pk-txt"><b>' + esc(s ? s.name || '未命名' : '（已刪除）') + '</b><small>' + esc(gameTxt(it.game)) + '</small></span></li>'; }).join('') + '</ol>' +
    (p.link ? (pk.err ? '<p class="cloud-msg warn">' + esc(pk.err) + '</p>' : '') +
        '<div class="kid-out"><div class="kid-qr" id="kid-qr" aria-label="QR code"></div><div class="kid-side"><label for="kid-url">連結</label><input id="kid-url" type="text" readonly value="' + esc(url) + '">' +
        '<div class="row-actions"><button class="btn primary" data-cloud="pk-copy">複製連結</button><button class="btn secondary" data-cloud="pk-open">打開試試</button><button class="btn secondary" data-cloud="pk-qr">下載 QR code</button></div>' +
        '<p class="cloud-note">題組或題庫修改後，學生打開同一個連結就是新的內容。完成進度只記在學生的那台裝置，隔天打開會重新開始；作答紀錄也只存在那台裝置。</p>' +
        '<button class="btn small danger" data-cloud="pk-stop">停止學生連結</button></div></div>'
      : '<p>學生用平板或電腦打開連結（或掃 QR code）就看到這 ' + (p.items || []).length + ' 個活動，' + (p.order === 'free' ? '自己選順序玩' : '一個一個玩完') + '，不用登入，也看不到老師專區。</p>' +
        '<label class="cloud-check"><input type="checkbox" id="kid-ok"><span>我確認題目和圖片裡<b>沒有學生的臉、姓名或其他個人資料</b>。題組裡的 ' + n + ' 份題庫也會開成學生連結：知道連結的人都能玩，但不會出現在題庫廣場。</span></label>' +
        '<div class="row-actions"><button class="btn" data-cloud="packs">返回</button><button class="btn primary" data-cloud="pk-make">產生學生連結</button></div>') +
    '<p class="cloud-msg" role="status"></p>' +
    (p.link ? '<div class="row-actions"><button class="btn" data-cloud="packs">返回題組</button><button class="btn" data-cloud="close">關閉</button></div>' : ''), true);
  if(p.link){
    try{ await loadQR(); const el = document.getElementById('kid-qr'); if(el){ const q = window.qrcode(0, 'M'); q.addData(url); q.make(); el.innerHTML = q.createSvgTag({cellSize: 6, margin: 2, scalable: true}); } }
    catch(e){ const el = document.getElementById('kid-qr'); if(el) el.textContent = 'QR code 載入失敗，請用上面的連結。'; }
  }
}
async function makePackLink(on){
  const g = GH(), p = packList().find(x => x.id === pk.id); if(!p) return;
  if(on){
    if(!box().querySelector('#kid-ok').checked){ say('請先勾選確認沒有學生個資。', true); return; }
    if(!(p.items || []).some(it => setOf(it.setId))){ say('這個題組的題庫都刪掉了，請先編輯題組。', true); return; }
    p.link = true; linkPackSets(p);
  } else p.link = false;
  p.at = Date.now();
  unlinkUnused();
  g.save(); say(on ? '正在上傳…' : '正在停止…');
  await syncNow(false);
  if(state === 'error'){ say(msg || '上傳沒有成功，請稍後再試。', true); return; }
  if(on){ if(pk.err) say(pk.err, true); else openPackLink(p.id); }
  else openPacks('已停止「' + (p.name || '題組') + '」的學生連結，舊的連結打不開了。');
}
function packClick(a, b){
  const d = pk.draft;
  if(a === 'packs') openPacks();
  else if(a === 'pk-new') openPackEdit(null);
  else if(a === 'pk-edit') openPackEdit(b.dataset.pid);
  else if(a === 'pk-del') delPack(b);
  else if(a === 'pk-link') openPackLink(b.dataset.pid);
  else if(a === 'pk-save') savePack();
  else if(a === 'pk-make') makePackLink(true);
  else if(a === 'pk-stop') makePackLink(false);
  else if(a === 'pk-open') window.open(packURL(pk.id), '_blank', 'noopener');
  else if(a === 'pk-copy'){ const u = packURL(pk.id); (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject()).then(() => say('已複製連結。'), () => { const i = document.getElementById('kid-url'); if(i){ i.select(); try{ document.execCommand('copy'); say('已複製連結。'); }catch(e){ say('請手動複製上面的連結。', true); } } }); }
  else if(a === 'pk-qr'){
    const el = document.querySelector('#kid-qr svg'), p = packList().find(x => x.id === pk.id); if(!el) return;
    const blob = new Blob([el.outerHTML], {type: 'image/svg+xml'}), u = URL.createObjectURL(blob), x = document.createElement('a');
    x.href = u; x.download = 'QR_題組_' + String((p && p.name) || '題組').replace(/[\\/:*?"<>|]/g, '') + '.svg'; document.body.appendChild(x); x.click(); x.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000);
  }
  else if(!d) return;
  else if(a === 'pk-order'){ readPackName(); d.order = b.dataset.v; paintPackEdit('[data-cloud="pk-order"][data-v="' + d.order + '"]'); }
  else if(a === 'pk-add'){ readPackName(); if(d.items.length < PACK_ITEMS && pk.pick){ d.items.push({setId: pk.pick, game: b.dataset.v}); } paintPackEdit('#pk-set'); say('已加入第 ' + d.items.length + ' 個活動。'); }
  else if(a === 'pk-rm'){ readPackName(); d.items.splice(+b.dataset.i, 1); paintPackEdit('#pk-set'); }
  else if(a === 'pk-up' || a === 'pk-down'){ readPackName(); const i = +b.dataset.i, j = a === 'pk-up' ? i - 1 : i + 1; if(j < 0 || j >= d.items.length) return; [d.items[i], d.items[j]] = [d.items[j], d.items[i]]; paintPackEdit('[data-cloud="' + a + '"][data-i="' + j + '"]'); }
}
document.addEventListener('change', e => {
  if(e.target && e.target.id === 'pk-set' && pk.draft){ readPackName(); pk.pick = e.target.value; paintPackEdit('#pk-set'); }
});
function onShareClick(a, b){
  if(/^kid/.test(a)){ kidClick(a, b); return; }
  if(/^pk-|^packs$/.test(a)){ packClick(a, b); return; }
  if(/^grp-/.test(a)){ grpClick(a, b); return; }
  if(a === 'cls-share'){ openClassShare(b.dataset.c); return; }
  if(a === 'cls-save'){ saveClassShare(b.dataset.c); return; }
  if(a === 'cls-leave'){ leaveClass(b.dataset.c); return; }
  const id = b.dataset.id;
  if(a === 'share') openShare(id);
  else if(a === 'share-save') saveShare(id);
  else if(a === 'collab-leave'){ const g = GH(), st = g.getStore(); st.sets = st.sets.filter(x => x.id !== id); g.save(); closeCloudModal(); g.render(); g.setStatus('已退出共編。'); }
  else if(a === 'close') closeCloudModal();
  else if(a === 'hub') openHub(b.dataset.tab);
  else if(a === 'hub-tab'){ hub.flash = null; hub.tab = b.dataset.tab; hub.items = []; hub.loading = true; hub.err = ''; paintHub(); loadHub(); }
  else if(a === 'hub-peek'){ hub.open[id] = !hub.open[id]; paintHub(); const f = modal && modal.querySelector('[data-cloud="hub-peek"][data-id="' + CSS.escape(id) + '"]'); if(f) f.focus(); }
  else if(a === 'hub-copy') copyShared(id);
  else if(a === 'hub-report') openReport(id);
  else if(a === 'report-cancel') openHub(b.dataset.tab);
  else if(a === 'report-send') sendReport(id, b.dataset.tab);
  else if(a === 'inbox-del'){ if(!id) return; fs.deleteDoc(fs.doc(db, 'shareTo', myEmail(), 'items', id)).then(() => { hub.items = hub.items.filter(x => x.inboxId !== id); paintHub(); }).catch(e => say(errTxt(e), true)); }
  else if(a === 'adm-samples') publishSamples();
  else if(a === 'adm-add') addAdmin();
  else if(a === 'adm-del'){ const e = b.dataset.email; if(b.dataset.armed !== '1'){ b.dataset.armed = '1'; b.textContent = '確定移除？'; return; } saveAdmins((hub.admins || []).filter(x => x !== e), '已移除管理員：' + e + '。'); }
  else if(a === 'adm-ok') adminAct(id, true);
  else if(a === 'adm-block') adminAct(id, false);
}

start();
