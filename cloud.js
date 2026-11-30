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
let isAdmin = false, isOwner = false, adminCount = 0;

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
      await fs.setDoc(fs.doc(col, s.id), {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', sample: !!s.sample, visibility: (s.share && s.share.mode) || 'private', deleted: false, updatedAt: now});
      await publish(s, meta, now);
      meta.sets[s.id] = {h, at: now};
    }
    // 3. 這台刪掉的題庫，雲端也標記刪除（別台下次同步時跟著刪）
    for(const id in meta.sets){ if(!ids.has(id)){ await fs.setDoc(fs.doc(col, id), {deleted: true, json: '', updatedAt: now}); await unpublish(id, meta); delete meta.sets[id]; } }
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
    '<p>這是共用的電腦或電子白板嗎？可以順便清除這台裝置上的題庫（' + n + ' 份）、作答紀錄、最近刪除、轉盤學生名單與老師錄音。雲端上的題庫不會被刪除，下次登入就會回來。</p>' +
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
  if(!configured){ paint(); return; }
  try{
    const [app, a, f] = await Promise.all([import(FB + 'firebase-app.js'), import(FB + 'firebase-auth.js'), import(FB + 'firebase-firestore.js')]);
    fa = a; fs = f;
    const fapp = app.initializeApp(firebaseConfig);
    auth = a.getAuth(fapp); auth.languageCode = 'zh-TW';
    db = f.getFirestore(fapp);
    // 本機測試用（正式網站不會用到）
    if(firebaseConfig.emulator){ f.connectFirestoreEmulator(db, '127.0.0.1', 8089); a.connectAuthEmulator(auth, 'http://127.0.0.1:9099', {disableWarnings: true}); window.__cloudTest = {fa: a, auth}; }
    a.onAuthStateChanged(auth, u => {
      user = u; state = u ? 'ok' : 'out'; msg = ''; isAdmin = false; isOwner = false; adminCount = 0;
      paint(); setStatus();
      if(u){ syncNow(true); checkAdmin(); } else closeCloudModal();
    });
  }catch(e){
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
    setId: s.id, visibility: s.share.mode === 'public' ? 'public' : 'people', updatedAt: now};
}
async function publish(s, meta, now){
  meta.shared = meta.shared || {};
  const mode = s.share && s.share.mode;
  if(!mode || mode === 'private'){ if(meta.shared[s.id]) await unpublish(s.id, meta); return; }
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
  document.querySelectorAll('[data-act="del-set"][data-id]').forEach(del => {
    const id = del.dataset.id, s = g.getStore().sets.find(x => x.id === id);
    if(!s) return;
    const mode = (s.share && s.share.mode) || 'private';
    const label = mode === 'public' ? '已公開' : mode === 'people' ? '已分享' : '分享';
    let b = del.parentNode.querySelector('[data-cloud="share"]');
    if(!b){ b = document.createElement('button'); b.className = 'btn small secondary'; b.dataset.cloud = 'share'; b.dataset.id = id; del.parentNode.insertBefore(b, del); }
    if(b.textContent !== label) b.textContent = label;
    b.setAttribute('aria-label', '分享設定：' + (s.name || '題庫') + '（目前' + MODE_TXT[mode] + '）');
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
async function openShare(id){
  const g = GH(), s = g.getStore().sets.find(x => x.id === id); if(!s) return;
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
      '<textarea id="cloud-em" rows="3" placeholder="例如：teacher.wang@gmail.com">' + esc((sh.emails || []).join('\n')) + '</textarea></div>' +
    '<label class="cloud-check"' + ((sh.mode || 'private') === 'private' ? ' hidden' : '') + '><input type="checkbox" id="cloud-ok"' + (sh.mode && sh.mode !== 'private' ? ' checked' : '') + '><span>我確認題目和圖片裡<b>沒有學生的臉、姓名或其他個人資料</b>，也沒有侵犯別人的著作權。</span></label>' +
    '<p class="cloud-note">別的老師只能「複製一份」去用，不會改到您的題庫。您之後修改題庫，分享出去的版本也會跟著更新。</p>' +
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
  if(mode !== 'private' && !b.querySelector('#cloud-ok').checked){ say('請先勾選確認沒有學生個資。', true); b.querySelector('#cloud-ok').focus(); return; }
  if(mode !== 'private' && bytes(JSON.stringify(s)) > MAX_BYTES){ say('這份題庫的圖片太多（超過約 1MB），沒辦法分享。可以先刪掉幾張照片。', true); return; }
  if(mode === 'private') delete s.share; else s.share = {mode, emails};
  g.save(); closeCloudModal(); addShareButtons();
  g.setStatus(mode === 'private' ? '已改成私人，正在從雲端取消分享…' : '正在分享…');
}

/* 題庫廣場／別人分享給我／檢舉審核 */
let hub = {tab: 'plaza', items: [], kw: '', subj: '', grade: '', open: {}};
function openHub(tab){
  if(!db){ const g = GH(); if(g) g.setStatus(configured ? '正在連線雲端，請稍等幾秒再按一次。' : '題庫廣場還沒設定。', true); return; }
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
function hubMatch(x){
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
  const meta = [x.subject, x.grade, (x.qn || 0) + ' 題'].filter(Boolean).map(esc).join('・');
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
      sel('subj', hub.subj, g.SUBJECTS.map(x => x[0]), '全部科目') + sel('grade', hub.grade, g.GRADES, '全部年級') + '</div>' : '') +
    '<p class="cloud-msg' + (hub.flash && hub.flash.warn ? ' warn' : '') + '" role="status">' + esc(hub.flash ? hub.flash.txt : '') + '</p>' +
    (hub.tab === 'admin' && isOwner ? '<div class="cloud-admin-tools"><p class="cloud-note">內建範例題庫放在題庫廣場，作者顯示「學習遊戲屋」。網站新增範例後，按這裡更新。</p><button class="btn small secondary" data-cloud="adm-samples">發布／更新內建範例到題庫廣場</button></div>' : '') +
    (hub.loading ? '<p class="cloud-note">讀取中…</p>' : hub.err ? '<p class="cloud-note warn">' + esc(hub.err) + '</p>' :
      list.length ? '<div class="cloud-list">' + list.map(cardHTML).join('') + '</div>' :
      '<p class="cloud-note">' + (hub.items.length ? '沒有符合的題庫，請換一個關鍵字、科目或年級。' : empty) + '</p>');
}
['input', 'change', 'compositionend'].forEach(ev => document.addEventListener(ev, e => {
  if(ev === 'change' && e.target && e.target.tagName !== 'SELECT') return;
  if(e.isComposing) return; // 注音輸入選字中先不重畫
  const k = e.target && e.target.dataset && e.target.dataset.cloudf; if(!k || !modal) return;
  if(k === 'kw') hub.kw = e.target.value; else if(k === 'subj') hub.subj = e.target.value; else if(k === 'grade') hub.grade = e.target.value;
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
    for(const s of list){
      const setId = 'sx-' + hash(s.name).replace(/[^a-z0-9]/g, '');
      const copy = JSON.parse(JSON.stringify(s)); copy.sample = false;
      const j = JSON.stringify(copy);
      const c = {json: j, name: s.name || '', subject: s.subject || '', grade: s.grade || '', tags: Array.isArray(s.tags) ? s.tags : [],
        qn: Array.isArray(s.questions) ? s.questions.length : 0, ownerUid: user.uid, ownerName: '學習遊戲屋', official: true,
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
      '<li><span><b>主管理員</b>' + (isOwner ? '　' + esc(myEmail()) : '') + '</span><span class="cloud-tag">固定，不能移除</span></li>' +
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
function onShareClick(a, b){
  const id = b.dataset.id;
  if(a === 'share') openShare(id);
  else if(a === 'share-save') saveShare(id);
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
