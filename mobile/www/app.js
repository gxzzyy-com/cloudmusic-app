/* 云端音乐 · 手机端 App（原生 JS，无构建步骤） */
(() => {
  'use strict';

  /* ---------------- 常量与状态 ---------------- */
  const K = { api: 'music_api_base', token: 'music_token', user: 'music_user', queue: 'music_queue', tab: 'music_tab', mode: 'music_mode' };
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(Number(s) || 0));
    return Math.floor(s / 60) + ':' + pad(s % 60);
  };

  const S = {
    api: normalizeApi((window.MUSIC_CONFIG && window.MUSIC_CONFIG.API) || localStorage.getItem(K.api) || ''),
    token: localStorage.getItem(K.token) || '',
    user: JSON.parse(localStorage.getItem(K.user) || 'null'),
    site: { name: '云端音乐', allow_register: true },
    tab: localStorage.getItem(K.tab) || 'home',
    page: null,
    queue: [],
    index: -1,
    playing: false,
    position: 0,
    duration: 0,
    shuffle: false,
    repeat: 'list',           // list | one | off
    mode: localStorage.getItem(K.mode) || 'list',   // list 列表循环 | one 单曲循环 | shuffle 随机播放
    favIds: new Set(),
    booted: false,
    playedReport: new Set(),
    downloads: new Map(),
  };

  const view = $('#view');
  const mini = $('#mini');
  const player = $('#player');
  let engine = null;                    // 播放内核：原生（后台播放）或 H5 音频
  let isNativeShell = false;

  /* ---------------- 小工具 ---------------- */
  function toast(msg, type = '') {
    const wrap = $('#toasts');
    const el = document.createElement('div');
    el.className = 'toast ' + type;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => { el.style.transition = '.3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 320); }, 2200);
  }

  function normalizeApi(v) {
    let s = String(v || '').trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    if (/\/admin$/i.test(s)) s = s.replace(/\/admin$/i, '');
    if (/api\.php$/i.test(s)) return s;
    return s + '/api.php';
  }

  function apiPath(action) {
    return S.api + (S.api.indexOf('?') >= 0 ? '&' : '?') + 'action=' + action;
  }

  async function api(action, data = null, method) {
    const isGet = method === 'GET' || data === null;
    const opt = { method: isGet ? 'GET' : 'POST', headers: {} };
    if (S.token) opt.headers.Authorization = 'Bearer ' + S.token;
    if (!isGet) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(data || {});
    }
    let res;
    try {
      res = await fetch(apiPath(action), opt);
    } catch (e) {
      throw new Error('连接不上服务器，请检查网络或服务器地址');
    }
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch (e) { throw new Error('服务器返回异常，请确认地址指向 api.php'); }
    if (json.code !== 0) {
      if (res.status === 401) clearAuth();
      throw new Error(json.msg || '请求失败');
    }
    return json.data;
  }

  function clearAuth() {
    S.token = ''; S.user = null; S.favIds.clear();
    localStorage.removeItem(K.token); localStorage.removeItem(K.user);
  }

  function saveAuth(token, user) {
    S.token = token; S.user = user;
    localStorage.setItem(K.token, token);
    localStorage.setItem(K.user, JSON.stringify(user));
  }

  /* ---------------- 离线存储 ---------------- */
  let dbPromise = null;
  function idb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('music_offline', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('tracks')) db.createObjectStore('tracks', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  async function idbOp(mode, fn) {
    const db = await idb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('tracks', mode);
      const store = tx.objectStore('tracks');
      let out;
      const ret = fn(store);
      if (ret) ret.onsuccess = () => { out = ret.result; };
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
    });
  }
  const idbGet = (id) => idbOp('readonly', (s) => s.get(id)).catch(() => null);
  const idbPut = (rec) => idbOp('readwrite', (s) => s.put(rec));
  const idbDel = (id) => idbOp('readwrite', (s) => s.delete(id));
  const idbAll = () => idbOp('readonly', (s) => s.getAll()).catch(() => []);

  const blobUrls = new Map();
  function offlineUrl(id, blob) {
    if (!blobUrls.has(id)) blobUrls.set(id, URL.createObjectURL(blob));
    return blobUrls.get(id);
  }

  function saveQueue() {
    try {
      localStorage.setItem(K.queue, JSON.stringify({ list: S.queue.slice(0, 200), index: S.index }));
    } catch (e) { /* 忽略配额错误 */ }
  }
  function restoreQueue() {
    try {
      const q = JSON.parse(localStorage.getItem(K.queue) || 'null');
      if (q && Array.isArray(q.list) && q.list.length) {
        S.queue = q.list;
        S.index = Math.min(Math.max(0, q.index || 0), q.list.length - 1);
      }
    } catch (e) { /* ignore */ }
  }

  /* ---------------- 播放器 ---------------- */
  let seeking = false;

  /* 原生内核把离线歌曲存在 App 私有目录，返回 file:// 地址；H5 内核用 IndexedDB + blob */
  function loadNativeDownloads() {
    try {
      const raw = JSON.parse(localStorage.getItem('music_native_downloads') || '{}') || {};
      S.nativeDl = new Map(Object.keys(raw).map((k) => [Number(k), raw[k]]));
    } catch (e) { S.nativeDl = new Map(); }
  }
  function saveNativeDownloads() {
    const obj = {};
    S.nativeDl.forEach((v, k) => { obj[k] = v; });
    try { localStorage.setItem('music_native_downloads', JSON.stringify(obj)); } catch (e) { /* 忽略 */ }
  }

  function ensureEngine() {
    if (engine) return engine;
    isNativeShell = !!(window.MusicPlayer && window.MusicPlayer.nativeAvailable);
    engine = window.MusicPlayer.create({
      onTrack: onEngineTrack,
      onState: onEngineState,
      onError: onEngineError,
    });
    if (engine.kind === 'native') {
      loadNativeDownloads();
      S.downloads = S.nativeDl;
    }
    engine.setRepeat(S.repeat);
    engine.setShuffle(S.shuffle);
    return engine;
  }

  async function resolvePlayUrl(song) {
    if (engine && engine.kind === 'native') {
      const rec = S.nativeDl && S.nativeDl.get(song.id);
      return rec ? rec.uri : mediaUrl(song, false);
    }
    const rec = await idbGet(song.id);
    return rec ? offlineUrl(song.id, rec.blob) : mediaUrl(song, false);
  }

  async function withPlayUrls(list) {
    const out = [];
    for (const s of list) out.push(Object.assign({}, s, { playUrl: await resolvePlayUrl(s) }));
    return out;
  }

  async function playFrom(list, idx) {
    if (!list || !list.length) return;
    S.queue = list.map((s) => Object.assign({}, s));
    S.index = Math.max(0, Math.min(idx, S.queue.length - 1));
    saveQueue();
    ensureEngine();
    const prepared = await withPlayUrls(S.queue);
    await engine.setQueue(prepared, S.index, { autoplay: true });
    applyTrackUI(S.index);
    mini.classList.add('show');
  }

  /* 播放内核切换曲目（点播 / 自动下一首 / 原生锁屏切歌）都会走这里 */
  function onEngineTrack(index, opts) {
    applyTrackUI(index);
    saveQueue();
    const song = currentSong();
    if (song) {
      reportPlay(song);
      setMediaSession(song);
    }
    if (!opts || opts.autoplay !== false) mini.classList.add('show');
    paintProgress(engine.getState());
  }

  function onEngineState(st) {
    S.playing = !!st.playing;
    S.position = st.position || 0;
    S.duration = st.duration || S.duration || 0;
    syncPlayState();
    if (!seeking) paintProgress(st);
    syncLyric(S.position);
  }

  let lastErrMsg = '';
  let lastErrAt = 0;
  function onEngineError(msg) {
    const now = Date.now();
    // 连播失败时内核会反复抛错，同一条 4 秒内只提示一次
    if (msg !== lastErrMsg || now - lastErrAt > 4000) {
      toast(msg, 'err');
      lastErrMsg = msg;
      lastErrAt = now;
    }
    S.playing = false;
    syncPlayState();
  }

  function reportPlay(song) {
    if (!song || S.playedReport.has(song.id)) return;
    S.playedReport.add(song.id);
    api('play&id=' + song.id, {}, 'POST').catch(() => {});
  }

  /* 把当前曲目信息刷到界面 */
  function applyTrackUI(index) {
    if (typeof index === 'number' && index >= 0) S.index = index;
    const song = currentSong();
    if (!song) return;
    const offline = !!(engine && engine.kind === 'native'
      ? (S.nativeDl && S.nativeDl.has(song.id))
      : S.downloads.has(song.id));
    $('#player-title').textContent = song.title;
    $('#player-artist').textContent = song.artist + (song.album ? ' · ' + song.album : '');
    $('#mini-title').textContent = song.title;
    $('#mini-artist').textContent = song.artist;
    const art = song.cover ? `<img src="${esc(song.cover)}" alt="">` : '♪';
    $('#mini-cover').innerHTML = art;
    $('#player-from').textContent = offline ? '离线播放' : '正在播放';
    $('#t-dur').textContent = fmtTime(song.duration);
    refreshFavButton();
    refreshDownloadButton();
    renderLyric(song);
    hydrateLyric(song);
    renderQueue();
    markPlayingRow();
    lastLyricIdx = -1;
  }

  function togglePlay() {
    if (!S.queue.length) { go('home'); toast('先选一首歌吧'); return; }
    ensureEngine();
    engine.toggle();
  }

  function nextSong() {
    if (!S.queue.length) return;
    ensureEngine();
    engine.next();
  }

  function prevSong() {
    if (!S.queue.length) return;
    ensureEngine();
    engine.previous();
  }

  /* ---------------- 播放模式：列表循环 / 单曲循环 / 随机播放，一个按钮循环 ---------------- */
  const MODES = [
    { key: 'list',    label: '列表循环', repeat: 'list', shuffle: false },
    { key: 'one',     label: '单曲循环', repeat: 'one',  shuffle: false },
    { key: 'shuffle', label: '随机播放', repeat: 'list', shuffle: true  },
  ];
  const MODE_ICONS = {
    list: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
    one: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/><path d="M11 10h1v4"/>',
    shuffle: '<path d="M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.8-1.1 2-1.7 3.3-1.7H22"/><path d="m18 2 4 4-4 4"/><path d="M2 6h1.9c1.5 0 2.9.9 3.6 2.2"/><path d="M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"/><path d="m18 14 4 4-4 4"/>',
  };

  function paintMode() {
    const m = MODES.find((x) => x.key === S.mode) || MODES[0];
    const btn = $('#btn-mode');
    if (!btn) return;
    $('#mode-icon').innerHTML = MODE_ICONS[m.key];
    const lab = $('#mode-label');
    if (lab) lab.textContent = m.label;
    btn.classList.toggle('active', m.key !== 'list');
    btn.setAttribute('aria-label', '播放模式：' + m.label);
    btn.title = m.label;
  }

  function applyMode(key, silent) {
    const m = MODES.find((x) => x.key === key) || MODES[0];
    S.mode = m.key;
    S.repeat = m.repeat;
    S.shuffle = m.shuffle;
    try { localStorage.setItem(K.mode, m.key); } catch (e) { /* ignore */ }
    if (engine) {
      engine.setRepeat(m.repeat);
      engine.setShuffle(m.shuffle);
    }
    paintMode();
    if (!silent) toast('播放模式：' + m.label);
  }

  function cycleMode() {
    const i = MODES.findIndex((x) => x.key === S.mode);
    applyMode(MODES[(i < 0 ? 0 : i + 1) % MODES.length].key);
  }

  function syncPlayState() {
    const playing = !!S.playing;
    const path = playing
      ? 'M7 5h4v14H7V5zm6 0h4v14h-4V5z'
      : 'M8 5v14l11-7z';
    $('#play-icon').innerHTML = `<path d="${path}"/>`;
    $('#mini-play-icon').setAttribute('d', path);
    player.classList.toggle('playing', playing);
    markPlayingRow();
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = playing ? 'playing' : 'paused'; } catch (e) { /* ignore */ }
    }
  }

  function markPlayingRow() {
    const cur = currentSong();
    $$('.row[data-song]').forEach((row) => {
      row.classList.toggle('playing', !!cur && Number(row.dataset.song) === cur.id);
    });
  }

  function setMediaSession(song) {
    if (!('mediaSession' in navigator) || !song) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: song.title,
        artist: song.artist,
        album: song.album || '',
        artwork: song.cover ? [{ src: song.cover, sizes: '512x512', type: 'image/jpeg' }] : [],
      });
      navigator.mediaSession.setActionHandler('play', () => { ensureEngine(); engine.play(); });
      navigator.mediaSession.setActionHandler('pause', () => { ensureEngine(); engine.pause(); });
      navigator.mediaSession.setActionHandler('previoustrack', prevSong);
      navigator.mediaSession.setActionHandler('nexttrack', nextSong);
      navigator.mediaSession.setActionHandler('seekto', (d) => { if (engine && d && d.seekTime != null) engine.seek(d.seekTime); });
    } catch (e) { /* 部分 WebView 不支持 */ }
  }

  /* ---------------- 歌词 ---------------- */
  let lyricLines = [];
  function parseLrc(text) {
    if (!text) return [];
    const out = [];
    // 服务器里有的歌词是富文本（带 <br />、<a> 标签和实体），先清成纯文本
    const clean = String(text)
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
    clean.split(/\r?\n/).forEach((raw) => {
      const line = raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      const m = line.match(/^\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*(.*)$/);
      if (m) {
        const body = m[4].replace(/\s+/g, ' ').trim();
        if (body) out.push({ t: Number(m[1]) * 60 + Number(m[2]) + Number('0.' + (m[3] || 0)), text: body });
      }
    });
    return out.sort((a, b) => a.t - b.t);
  }

  function renderLyric(song) {
    lyricLines = parseLrc(song && song.lyric);
    const box = $('#lyric-lines');
    box.innerHTML = lyricLines.length
      ? lyricLines.map((l) => `<div class="line">${esc(l.text)}</div>`).join('')
      : '<div class="line empty">纯音乐 / 暂无歌词</div>';
    box.scrollTop = 0;
    requestAnimationFrame(centerLyric);
  }

  /* 歌词不满一屏时垂直居中，长了就正常滚动 */
  function centerLyric() {
    const box = $('#lyric-lines');
    if (!box || !box.children.length) return;
    const content = Array.from(box.children).reduce((h, el) => h + el.offsetHeight, 0);
    const pad = Math.max(10, Math.round((box.clientHeight - content) / 2));
    box.style.paddingTop = pad + 'px';
    box.style.paddingBottom = pad + 'px';
  }

  let lastLyricIdx = -1;
  function syncLyric(position) {
    if (!lyricLines.length) return;
    const t = typeof position === 'number' ? position : (S.position || 0);
    let idx = -1;
    for (let i = 0; i < lyricLines.length; i++) {
      if (lyricLines[i].t <= t) idx = i; else break;
    }
    if (idx === lastLyricIdx) return;
    lastLyricIdx = idx;
    const lines = $$('#lyric-lines .line');
    lines.forEach((el, i) => el.classList.toggle('on', i === idx));
    const active = lines[idx];
    const box = $('#lyric-lines');
    if (active && box && player.classList.contains('open')) {
      const boxRect = box.getBoundingClientRect();
      const aRect = active.getBoundingClientRect();
      const delta = (aRect.top - boxRect.top) - (box.clientHeight - aRect.height) / 2;
      box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: 'smooth' });
    }
  }

  /* 离线歌曲可能没带歌词（旧下载记录、或队列里是旧数据），先查本地记录，再回源补一次并写回本地 */
  const lyricFetching = new Set();
  function patchQueueLyric(song) {
    if (!song || !song.id) return;
    S.queue.forEach((s) => {
      if (s.id === song.id && !s.lyric) s.lyric = song.lyric;
    });
    saveQueue();
  }
  function applyFetchedLyric(song, text, album) {
    song.lyric = text;
    if (!song.album && album) song.album = album;
    patchQueueLyric(song);
    const cur = currentSong();
    if (cur && cur.id === song.id) {
      renderLyric(cur);
      lastLyricIdx = -1;
      syncLyric(S.position || 0);
    }
  }
  async function hydrateLyric(song) {
    if (!song || song.lyric || !song.id) return;
    // 1) 本地离线记录里可能存了歌词（断网也能显示）
    try {
      const rec = engine && engine.kind === 'native' ? S.nativeDl.get(song.id) : await idbGet(song.id);
      if (rec && rec.lyric) { applyFetchedLyric(song, rec.lyric, rec.album); return; }
    } catch (e) { /* 忽略 */ }
    // 2) 回源服务器（歌曲详情是公开接口，不登录也能补歌词）
    if (!S.api || lyricFetching.has(song.id)) return;
    lyricFetching.add(song.id);
    try {
      const d = await api('song&id=' + song.id);
      const full = d && d.song;
      if (!full || !full.lyric) return;
      applyFetchedLyric(song, full.lyric, full.album);
      try {
        if (engine && engine.kind === 'native') {
          const rec = S.nativeDl.get(song.id);
          if (rec) { rec.lyric = full.lyric; rec.album = song.album; saveNativeDownloads(); }
        } else {
          const rec = await idbGet(song.id);
          if (rec) { rec.lyric = full.lyric; rec.album = song.album; await idbPut(rec); }
        }
      } catch (e) { /* 本地写回失败不影响播放 */ }
    } catch (e) { /* 断网或未登录，保持“暂无歌词” */ }
    finally { lyricFetching.delete(song.id); }
  }

  /* ---------------- 收藏 / 下载 ---------------- */
  function currentSong() { return S.queue[S.index] || null; }

  function refreshFavButton() {
    const song = currentSong();
    const btn = $('#btn-fav');
    const on = song && S.favIds.has(song.id);
    btn.classList.toggle('active', !!on);
    btn.querySelector('svg path').setAttribute('fill', on ? 'currentColor' : 'none');
    btn.querySelector('svg path').setAttribute('stroke', 'currentColor');
    btn.querySelector('svg').setAttribute('stroke-width', '1.6');
    btn.querySelector('span').textContent = on ? '已收藏' : '收藏';
  }

  async function toggleFav() {
    const song = currentSong();
    if (!song) return;
    if (!S.token) { closePlayer(); go('mine'); toast('登录后才能收藏'); return; }
    try {
      const d = await api('favorite', { song_id: song.id }, 'POST');
      if (d.favored) S.favIds.add(song.id); else S.favIds.delete(song.id);
      refreshFavButton();
      toast(d.favored ? '已加入我的收藏' : '已取消收藏', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  function refreshDownloadButton() {
    const song = currentSong();
    const has = !!(song && S.downloads.has(song.id));
    const btn = $('#btn-download');
    btn.classList.toggle('active', has);
    const label = has ? '已下载' : '下载';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    const txt = $('#dl-label');
    if (txt) txt.textContent = label;
  }

  async function toggleDownload() {
    const song = currentSong();
    if (!song) { toast('先播放一首歌'); return; }
    if (!S.token) { closePlayer(); go('mine'); toast('登录后才能下载离线歌曲', 'err'); return; }
    const nativeMode = engine && engine.kind === 'native';
    if (S.downloads.has(song.id)) {
      if (nativeMode) {
        const rec = S.nativeDl.get(song.id);
        try {
          const Filesystem = window.Capacitor.Plugins.Filesystem;
          if (rec && rec.path) await Filesystem.deleteFile({ path: rec.path, directory: 'DATA' });
        } catch (e) { /* 文件可能已不存在 */ }
        S.nativeDl.delete(song.id);
        saveNativeDownloads();
      } else {
        await idbDel(song.id);
        S.downloads.delete(song.id);
        if (blobUrls.has(song.id)) { URL.revokeObjectURL(blobUrls.get(song.id)); blobUrls.delete(song.id); }
      }
      refreshDownloadButton();
      toast('已删除离线文件');
      return;
    }
    toast('开始下载…');
    try {
      if (nativeMode) await nativeDownload(song);
      else await webDownload(song);
      refreshDownloadButton();
      toast('已保存到本地，断网也能听', 'ok');
    } catch (e) {
      toast('下载失败：' + e.message + '（若一直失败，请确认服务器已更新 api.php）', 'err');
    }
  }

  /* 音频统一走服务器代理：外链防盗链/CORS、URL 里有中文空格导致播放器报错，都能绕过去 */
  function mediaUrl(song, download) {
    if (mediaOk === false) return (song && song.url) || '';
    if (!song || !song.id || !S.api) return (song && song.url) || '';
    let u = S.api + (S.api.indexOf('?') >= 0 ? '&' : '?') + 'action=media&id=' + encodeURIComponent(song.id);
    if (download) u += '&dl=1';
    else if (S.token) u += '&t=' + encodeURIComponent(S.token);
    return u;
  }

  async function webDownload(song) {
    const res = await fetch(mediaUrl(song, true), { mode: 'cors' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (blob.size < 1024) throw new Error('文件异常');
    // 歌词一并落盘，离线也能显示（本地旧记录里有就沿用）
    let lyric = song.lyric || '';
    if (!lyric) {
      try {
        const d = await api('song&id=' + song.id);
        if (d && d.song && d.song.lyric) lyric = d.song.lyric;
      } catch (e) { /* 拿不到歌词不影响下载 */ }
    }
    await idbPut({ id: song.id, title: song.title, artist: song.artist, album: song.album || '', cover: song.cover, duration: song.duration, lyric, size: blob.size, blob, savedAt: Date.now() });
    S.downloads.set(song.id, { id: song.id, title: song.title, artist: song.artist, cover: song.cover, size: blob.size });
  }

  async function nativeDownload(song) {
    const Filesystem = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.Filesystem;
    if (!Filesystem) throw new Error('缺少文件系统插件，请先 npm install 并 npx cap sync');
    const res = await fetch(mediaUrl(song, true), { mode: 'cors' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    if (blob.size < 1024) throw new Error('文件异常');
    let lyric = song.lyric || '';
    if (!lyric) {
      try {
        const d = await api('song&id=' + song.id);
        if (d && d.song && d.song.lyric) lyric = d.song.lyric;
      } catch (e) { /* 拿不到歌词不影响下载 */ }
    }
    const b64 = await blobToBase64(blob);
    const ext = (String(song.url || '').split('?')[0].match(/\.([a-z0-9]{2,4})$/i) || [null, 'mp3'])[1];
    const path = `offline/${song.id}.${ext}`;
    await Filesystem.writeFile({ path, data: b64, directory: 'DATA', recursive: true });
    const done = await Filesystem.getUri({ path, directory: 'DATA' });
    S.nativeDl.set(song.id, {
      id: song.id, path, uri: done.uri, size: blob.size,
      title: song.title, artist: song.artist, album: song.album || '', cover: song.cover,
      duration: song.duration, lyric, savedAt: Date.now(),
    });
    saveNativeDownloads();
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => {
        const s = String(fr.result || '');
        resolve(s.slice(s.indexOf(',') + 1));
      };
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(blob);
    });
  }

  /* ---------------- 渲染：骨架 ---------------- */
  let backHandler = null;
  function setHeader(title, sub, back) {
    $('#site-name').textContent = title;
    $('#site-sub').textContent = sub || '';
    $('#btn-back').hidden = !back;
    backHandler = back || null;
  }

  function go(tab) {
    S.tab = tab; S.page = null;
    localStorage.setItem(K.tab, tab);
    render();
  }
  function goPage(name, param) {
    S.page = { name, param };
    render();
  }

  function render() {
    $$('#tabbar .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === (S.page ? '' : S.tab)));
    if (!S.booted) { renderSetup(!S.api); return; }
    if (S.page) return renderPage();
    return renderTab();
  }

  function renderTab() {
    if (S.tab === 'home') return renderHome();
    if (S.tab === 'playlists') return renderPlaylists();
    if (S.tab === 'search') return renderSearch();
    return renderMine();
  }

  function skeleton(n = 5) {
    return Array.from({ length: n }, () => '<div class="skeleton"></div>').join('');
  }

  /* ---------------- 首次配置 ---------------- */
  function renderSetup(first) {
    setHeader('连接你的音乐库', '');
    view.innerHTML = `
      <div class="auth">
        <h2>${first ? '欢迎使用云端音乐' : '服务器设置'}</h2>
        <p class="sub">填写你的服务器地址，App 会连接后端读取歌曲。</p>
        <input class="input" id="api-input" placeholder="https://music.example.com/server" value="${esc(S.api)}">
        <div class="hint" style="font-size:11.5px;color:#6b6f86;line-height:1.8;margin:8px 0 18px">
          支持填写：域名 / 目录 / 完整 api.php 地址<br>
          例如 <b>https://music.example.com/server</b><br>
          本机调试可用 <b>http://192.168.1.5:8080</b>
        </div>
        <button class="btn accent block" id="btn-connect">连接服务器</button>
      </div>`;
    $('#btn-connect').addEventListener('click', async () => {
      const url = normalizeApi($('#api-input').value);
      if (!url) return toast('请填写服务器地址', 'err');
      const btn = $('#btn-connect');
      btn.textContent = '连接中…'; btn.style.opacity = '.7';
      S.api = url;
      try {
        await bootstrap();
        localStorage.setItem(K.api, url);
        S.booted = true;
        toast('连接成功', 'ok');
        render();
      } catch (e) {
        btn.textContent = '连接服务器'; btn.style.opacity = '1';
        toast(e.message, 'err');
      }
    });
  }

  /* 服务器是否已更新到带 media 代理的 api.php；没更新就退回直连音频地址，避免整站播放失败 */
  let mediaOk = null;
  async function probeMedia() {
    if (mediaOk !== null || !S.api) return mediaOk;
    try {
      const res = await fetch(apiPath('media') + '&id=0');
      const txt = await res.text();
      let j = null;
      try { j = JSON.parse(txt); } catch (e) { j = null; }
      // 新版 api.php 对 id=0 会回 400「缺少歌曲 ID」；旧版是 404「未知接口」
      mediaOk = !!(j && /缺少歌曲/.test(String(j.msg || '')));
    } catch (e) { mediaOk = false; }
    return mediaOk;
  }

  async function bootstrap() {
    await probeMedia();
    const d = await api('bootstrap');
    S.site = d.site || S.site;
    if (d.user) { S.user = d.user; localStorage.setItem(K.user, JSON.stringify(d.user)); }
    if (S.token) {
      try { const r = await api('me'); S.user = r.user; localStorage.setItem(K.user, JSON.stringify(r.user)); } catch (e) { /* token 失效已清理 */ }
    }
    loadFavIds();
  }

  async function loadFavIds() {
    if (!S.token) { S.favIds.clear(); return; }
    try {
      const d = await api('favorites');
      S.favIds = new Set(d.list.map((s) => s.id));
      refreshFavButton();
    } catch (e) { /* ignore */ }
  }

  /* ---------------- 歌曲行 ---------------- */
  function songRows(list, emptyText, opts = {}) {
    if (!list.length) return `<div class="empty"><div class="big">♪</div>${esc(emptyText || '暂无歌曲')}</div>`;
    return list.map((s, i) => `
      <div class="row" data-idx="${i}" data-song="${s.id}">
        <div class="cover">${s.cover ? `<img src="${esc(s.cover)}" alt="" loading="lazy">` : '♪'}</div>
        <div class="meta">
          <div class="name">${esc(s.title)}</div>
          <div class="desc">${esc(s.artist)}${s.album ? ' · ' + esc(s.album) : ''}</div>
        </div>
        <div class="tail">${fmtTime(s.duration)}</div>
        ${opts.remove ? `<button class="row-x" data-rm="${s.id}" aria-label="移出歌单">×</button>`
                      : `<button class="row-more" data-more="${s.id}" aria-label="更多">⋯</button>`}
      </div>`).join('');
  }

  function bindRows(list) {
    $$('.row[data-idx]').forEach((row) => {
      row.addEventListener('click', (e) => {
        const i = Number(row.dataset.idx);
        if (e.target.closest('.row-more')) { openSongSheet(list[i]); return; }
        if (e.target.closest('.row-x')) return;
        playFrom(list, i);
        openPlayer();
      });
    });
  }

  /* ---------------- 首页 ---------------- */
  async function renderHome() {
    setHeader(S.site.name || '云端音乐', '随时随地，听你想听');
    view.innerHTML = `<div class="sec">${skeleton(2)}</div><div class="sec">${skeleton(4)}</div>`;
    let songs = [], playlists = [];
    try {
      const [s, p] = await Promise.all([api('songs&size=12&page=1'), api('playlists')]);
      songs = s.list; playlists = p.list;
    } catch (e) {
      view.innerHTML = `<div class="empty"><div class="big">⚠</div>${esc(e.message)}<br><br><button class="btn" id="retry">重试</button></div>`;
      $('#retry') && $('#retry').addEventListener('click', renderHome);
      return;
    }
    if (!songs.length && !playlists.length) {
      view.innerHTML = `<div class="empty"><div class="big">♪</div>音乐库还是空的<br>去电脑端「管理后台」上传歌曲后再回来</div>`;
      return;
    }
    view.innerHTML = `
      <div class="hero">
        <span class="tag">云端音乐库</span>
        <h2>今天想听点什么？</h2>
        <p>${songs.length} 首在线歌曲 · ${playlists.length} 个歌单</p>
        <div class="hero-btns">
          <button class="btn" id="hero-play">▶ 随机播放</button>
          <button class="btn ghost" id="hero-all">全部歌曲</button>
        </div>
      </div>
      ${playlists.length ? `
      <div class="sec"><div class="sec-head"><h2>歌单</h2><span class="more" id="more-pl">全部 ›</span></div></div>
      <div class="pl-scroll">
        ${playlists.slice(0, 8).map((p) => `<div class="pl-item" data-pl="${p.id}">
          <div class="thumb">${p.cover ? `<img src="${esc(p.cover)}" alt="" loading="lazy">` : '≡'}<span class="cnt">${p.song_count} 首</span></div>
          <div class="t">${esc(p.name)}</div>
        </div>`).join('')}
      </div>` : ''}
      <div class="sec">
        <div class="sec-head"><h2>最新上架</h2><span class="more" id="more-songs">全部 ›</span></div>
        <div id="home-songs">${songRows(songs, '暂无歌曲')}</div>
      </div>`;
    bindRows(songs);
    $('#hero-play').addEventListener('click', () => {
      if (!songs.length) return toast('还没有歌曲');
      const i = Math.floor(Math.random() * songs.length);
      playFrom(songs, i); openPlayer();
    });
    $('#hero-all').addEventListener('click', () => goPage('allSongs'));
    $('#more-songs').addEventListener('click', () => goPage('allSongs'));
    $('#more-pl').addEventListener('click', () => go('playlists'));
    $$('.pl-item').forEach((el) => el.addEventListener('click', () => goPage('playlist', Number(el.dataset.pl))));
  }

  /* ---------------- 全部歌曲 ---------------- */
  async function renderAllSongs() {
    setHeader('全部歌曲', '', () => go(S.tab));
    view.innerHTML = `${skeleton(6)}`;
    try {
      const d = await api('songs&size=100&page=1');
      view.innerHTML = `<div class="sec" style="margin-top:10px">
        <div class="sec-head"><h2>共 ${d.total} 首</h2><span class="more" id="play-all">▶ 播放全部</span></div>
        <div id="list">${songRows(d.list)}</div></div>`;
      bindRows(d.list);
      $('#play-all').addEventListener('click', () => { if (d.list.length) { playFrom(d.list, 0); openPlayer(); } });
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }

  /* ---------------- 歌单 ---------------- */
  async function renderPlaylists() {
    setHeader('歌单', '我的歌单 & 官方精选');
    view.innerHTML = `<div class="sec">${skeleton(5)}</div>`;
    let list = [];
    try { list = (await api('playlists')).list; } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return;
    }
    const mine = list.filter((p) => p.owner === 'mine');
    const official = list.filter((p) => p.owner === 'official');
    const plRow = (p) => `
      <div class="row" data-pl="${p.id}">
        <div class="cover" style="width:56px;height:56px;flex-basis:56px;border-radius:14px">${p.cover ? `<img src="${esc(p.cover)}" alt="" loading="lazy">` : '≡'}</div>
        <div class="meta"><div class="name">${esc(p.name)}</div><div class="desc">${esc(p.description || '暂无描述')}</div></div>
        <div class="tail">${p.song_count} 首</div>
      </div>`;
    view.innerHTML = `
      <div class="sec" style="margin-top:12px">
        <div class="sec-head"><h2>我的歌单</h2>${S.user ? '<span class="more" id="pl-new">＋ 新建</span>' : ''}</div>
        ${S.user
          ? (mine.length ? mine.map((p) => plRow(p)).join('') : '<div class="empty" style="padding:26px 0"><div class="big">＋</div>还没有自己的歌单<br>点右上角「新建」创建一个</div>')
          : '<div class="empty" style="padding:26px 0"><div class="big">♪</div>登录后就能创建自己的歌单</div>'}
      </div>
      <div class="sec">
        <div class="sec-head"><h2>官方精选</h2></div>
        ${official.length ? official.map((p) => plRow(p)).join('') : '<div class="empty" style="padding:26px 0">暂无官方歌单</div>'}
      </div>
    `;
    $$('.row[data-pl]').forEach((r) => r.addEventListener('click', () => goPage('playlist', Number(r.dataset.pl))));
    const niu = $('#pl-new');
    if (niu) niu.addEventListener('click', () => openPlaylistForm());
  }

  async function renderPlaylistDetail(id) {
    setHeader('歌单', '', () => go('playlists'));
    view.innerHTML = `${skeleton(4)}`;
    let d;
    try { d = await api('playlist&id=' + id); } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return;
    }
    const { playlist, list } = d;
    const editable = !!playlist.can_edit;
    setHeader(playlist.name, `${list.length} 首歌曲`, () => go('playlists'));
    view.innerHTML = `
      <div class="detail-head" style="padding-top:10px">
        <div class="big-cover">${playlist.cover ? `<img src="${esc(playlist.cover)}" alt="">` : '≡'}</div>
        <div style="min-width:0">
          <h2>${esc(playlist.name)}</h2>
          <p>${ownerTag ? `<span style="color:#9b8cff">${esc(ownerTag.replace(' · ', ''))}</span><br>` : ''}${esc(playlist.description || '暂无描述')}<br>${list.length} 首歌曲</p>
          <div class="pl-acts">
            <button class="btn accent" id="play-all">▶ 播放全部</button>
            ${editable ? '<button class="btn ghost" id="pl-add">＋ 添加歌曲</button>' : ''}
            ${editable ? '<button class="btn ghost" id="pl-edit">编辑</button>' : ''}
            ${editable ? '<button class="btn ghost" id="pl-del" style="color:#ff8a9a">删除</button>' : ''}
          </div>
        </div>
      </div>
      <div class="sec">${songRows(list, editable ? '还没有歌曲，点「添加歌曲」挑几首' : '这个歌单还没有歌曲', { remove: editable })}</div>`;
    bindRows(list);
    $('#play-all').addEventListener('click', () => { if (list.length) { playFrom(list, 0); openPlayer(); } });
    if (!editable) return;
    $('#pl-edit').addEventListener('click', () => openPlaylistForm(playlist));
    $('#pl-add').addEventListener('click', () => openAddSongsSheet(playlist, list));
    $('#pl-del').addEventListener('click', async () => {
      if (!window.confirm(`确定删除歌单「${playlist.name}」？`)) return;
      try {
        await api('playlist-delete', { id: playlist.id }, 'POST');
        toast('歌单已删除', 'ok');
        go('playlists');
      } catch (e) { toast(e.message, 'err'); }
    });
    $$('.row-x[data-rm]').forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const songId = Number(b.dataset.rm);
      try {
        await api('playlist-song', { playlist_id: playlist.id, song_id: songId, op: 'remove' }, 'POST');
        toast('已移出歌单');
        renderPlaylistDetail(playlist.id);
      } catch (err) { toast(err.message, 'err'); }
    }));
  }

  /* ---------------- 底部操作面板 ---------------- */
  function openSheet(title, html) {
    $('#sheet-title').textContent = title;
    $('#sheet-body').innerHTML = html;
    $('#sheet-mask').classList.add('open');
    $('#sheet').classList.add('open');
  }
  function closeSheet() {
    $('#sheet-mask').classList.remove('open');
    $('#sheet').classList.remove('open');
  }
  function bindSheet() {
    $('#sheet-close').addEventListener('click', closeSheet);
    $('#sheet-mask').addEventListener('click', closeSheet);
  }

  /* 单曲操作面板 */
  function openSongSheet(song) {
    if (!song) return;
    const favored = S.favIds.has(song.id);
    openSheet(song.title, `
      <div class="sheet-item" data-act="fav">
        <div class="si-name">${favored ? '取消收藏' : '收藏这首歌'}</div>
        <div class="si-sub">${favored ? '♥' : '♡'}</div>
      </div>
      <div class="sheet-item" data-act="add">
        <div class="si-name">加入歌单</div><div class="si-sub">›</div>
      </div>`);
    $$('#sheet-body .sheet-item').forEach((it) => it.addEventListener('click', async () => {
      if (it.dataset.act === 'fav') {
        closeSheet();
        if (!S.user) { toast('登录后才能收藏', 'err'); go('mine'); return; }
        try {
          const d = await api('favorite', { song_id: song.id }, 'POST');
          if (d.favored) S.favIds.add(song.id); else S.favIds.delete(song.id);
          refreshFavButton();
          toast(d.favored ? '已加入我的收藏' : '已取消收藏', 'ok');
        } catch (e) { toast(e.message, 'err'); }
        return;
      }
      openAddToPlaylist(song);
    }));
  }

  /* 选择歌单 */
  async function openAddToPlaylist(song) {
    if (!S.user) { toast('登录后才能建歌单', 'err'); go('mine'); return; }
    openSheet('加入歌单', '<div class="sheet-empty">加载中…</div>');
    let mine = [];
    try { mine = (await api('playlists')).list.filter((p) => p.owner === 'mine'); } catch (e) {
      $('#sheet-body').innerHTML = `<div class="sheet-empty">${esc(e.message)}</div>`; return;
    }
    $('#sheet-body').innerHTML = `
      ${mine.map((p) => `<div class="sheet-item" data-pl="${p.id}">
          <div class="si-name">${esc(p.name)}</div><div class="si-sub">${p.song_count} 首 ›</div>
        </div>`).join('')}
      ${mine.length ? '<div class="sheet-divider"></div>' : ''}
      <div class="sheet-item" data-new="1"><div class="si-name" style="color:#b9a6ff">＋ 新建歌单</div></div>`;
    $$('#sheet-body [data-pl]').forEach((it) => it.addEventListener('click', async () => {
      try {
        await api('playlist-song', { playlist_id: Number(it.dataset.pl), song_id: song.id, op: 'add' }, 'POST');
        toast('已加入歌单', 'ok');
        closeSheet();
      } catch (e) { toast(e.message, 'err'); }
    }));
    const nw = $('#sheet-body [data-new]');
    if (nw) nw.addEventListener('click', () => openPlaylistForm(null, song));
  }

  /* 新建 / 编辑歌单 */
  function openPlaylistForm(playlist, addSong) {
    const editing = !!playlist;
    openSheet(editing ? '编辑歌单' : '新建歌单', `
      <div class="sheet-form">
        <div class="field"><label>歌单名称</label><input class="input" id="pl-name" maxlength="60" placeholder="例如：通勤路上" value="${esc(editing ? playlist.name : '')}"></div>
        <div class="field"><label>简介（可选）</label><input class="input" id="pl-desc" maxlength="300" placeholder="一句话说明" value="${esc(editing ? (playlist.description || '') : '')}"></div>
        <button class="btn accent block" id="pl-save">${editing ? '保存修改' : '创建歌单'}</button>
      </div>`);
    setTimeout(() => { const el = $('#pl-name'); if (el) el.focus(); }, 260);
    $('#pl-save').addEventListener('click', async () => {
      const name = $('#pl-name').value.trim();
      const description = $('#pl-desc').value.trim();
      if (!name) return toast('请填写歌单名称', 'err');
      const btn = $('#pl-save');
      btn.textContent = '保存中…'; btn.style.opacity = '.7';
      try {
        const payload = { name, description };
        if (editing) payload.id = playlist.id;
        const d = await api('playlist-save', payload, 'POST');
        if (addSong) {
          await api('playlist-song', { playlist_id: d.id, song_id: addSong.id, op: 'add' }, 'POST').catch(() => {});
        }
        closeSheet();
        toast(editing ? '歌单已更新' : '歌单已创建', 'ok');
        if (addSong) render();
        else if (editing) goPage('playlist', playlist.id);
        else go('playlists');
      } catch (e) {
        btn.textContent = editing ? '保存修改' : '创建歌单'; btn.style.opacity = '1';
        toast(e.message, 'err');
      }
    });
  }

  /* 往我的歌单里挑歌 */
  async function openAddSongsSheet(playlist, current) {
    openSheet('添加歌曲', '<div class="sheet-empty">加载中…</div>');
    let all = [];
    try { all = (await api('songs&size=100&page=1')).list; } catch (e) {
      $('#sheet-body').innerHTML = `<div class="sheet-empty">${esc(e.message)}</div>`; return;
    }
    const inIds = new Set(current.map((s) => s.id));
    $('#sheet-body').innerHTML = all.length ? all.map((s) => `
      <div class="sheet-item" data-song="${s.id}">
        <div class="si-name">${esc(s.title)}<span style="color:#6b6f86;font-size:12px"> · ${esc(s.artist)}</span></div>
        <div class="si-flag">${inIds.has(s.id) ? '已在歌单' : '＋'}</div>
      </div>`).join('') : '<div class="sheet-empty">歌曲库还是空的</div>';
    $$('#sheet-body [data-song]').forEach((it) => it.addEventListener('click', async () => {
      const sid = Number(it.dataset.song);
      if (inIds.has(sid)) return;
      try {
        await api('playlist-song', { playlist_id: playlist.id, song_id: sid, op: 'add' }, 'POST');
        inIds.add(sid);
        it.querySelector('.si-flag').textContent = '已在歌单';
        toast('已加入', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    }));
  }

  /* ---------------- 搜索 ---------------- */
  /* 关键：输入过程中绝不重建搜索框节点，只刷新结果区。
     旧写法每次输入都 view.innerHTML=... 再 focus()，节点被换掉、光标丢失、
     页面被 focus 拉回顶部，中文输入法还会断在拼字中间，所以“一输入就没法用”。 */
  let searchSeq = 0;

  function renderSearch() {
    setHeader('搜索', '找歌、找歌手');
    view.innerHTML = `
      <div class="search-bar">
        <div class="box">
          <input class="input" id="kw" placeholder="搜索歌曲 / 歌手 / 专辑" value="${esc(S.kw || '')}"
            enterkeyhint="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false">
        </div>
      </div>
      <div id="search-result"></div>`;
    const input = $('#kw');
    let timer = null;
    let composing = false;

    const schedule = () => {
      S.kw = input.value;
      clearTimeout(timer);
      if (composing) return;
      const v = input.value.trim();
      timer = setTimeout(() => runSearch(v), 320);
    };

    input.addEventListener('compositionstart', () => { composing = true; clearTimeout(timer); });
    input.addEventListener('compositionend', () => { composing = false; schedule(); });
    input.addEventListener('input', schedule);
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      clearTimeout(timer);
      composing = false;
      e.preventDefault();
      runSearch(input.value.trim());
    });

    const kw = (S.kw || '').trim();
    if (kw) runSearch(kw); else loadHot();
  }

  async function runSearch(keyword) {
    const box = $('#search-result');
    if (!box) return;
    if (!keyword) { searchSeq++; return loadHot(); }
    const seq = ++searchSeq;
    box.innerHTML = `<div class="sec"><div class="sec-head"><h2>搜索中…</h2></div>${skeleton(4)}</div>`;
    try {
      const d = await api('songs&size=50&page=1&keyword=' + encodeURIComponent(keyword));
      if (seq !== searchSeq) return;                 // 只认最后一次查询，防止旧请求盖新结果
      const out = $('#search-result');
      if (!out) return;
      const list = d.list || [];
      out.innerHTML = list.length
        ? `<div class="sec">${songRows(list)}</div>`
        : '<div class="empty"><div class="big">🔍</div>没有找到相关歌曲</div>';
      bindRows(list);
    } catch (e) {
      if (seq !== searchSeq) return;
      const out = $('#search-result');
      if (out) out.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }

  async function loadHot() {
    const seq = ++searchSeq;
    const box = $('#search-result');
    if (box) box.innerHTML = `<div class="sec"><div class="sec-head"><h2>大家都在听</h2></div><div id="hot">${skeleton(5)}</div></div>`;
    try {
      const d = await api('songs&size=10&page=1');
      if (seq !== searchSeq) return;
      const hot = $('#hot');
      if (!hot) return;
      hot.innerHTML = songRows(d.list || []);
      bindRows(d.list || []);
    } catch (e) {
      if (seq !== searchSeq) return;
      const hot = $('#hot');
      if (hot) hot.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }

  /* ---------------- 我的 ---------------- */
  function renderMine() {
    setHeader('我的', '');
    if (!S.user) {
      view.innerHTML = `
        <div class="me-card">
          <div class="ava">♪</div>
          <div><div class="n">尚未登录</div><div class="d">登录后可同步收藏</div></div>
        </div>
        <div class="auth" style="margin-top:20px">
          <h2 id="auth-title">登录</h2>
          <p class="sub" id="auth-sub">用手机端账号登录，收藏会跟着你走</p>
          <div id="nick-wrap" style="display:none"><input class="input" id="nick" placeholder="昵称（可选）"></div>
          <input class="input" id="username" placeholder="用户名" autocomplete="username">
          <input class="input" id="password" type="password" placeholder="密码（至少 6 位）" autocomplete="current-password">
          <button class="btn accent block" id="btn-auth">登录</button>
          ${S.site.allow_register ? `<div class="switch">还没有账号？<b id="toggle-reg">注册一个</b></div>` : ''}
        </div>`;
      let mode = 'login';
      const setMode = (m) => {
        mode = m;
        $('#auth-title').textContent = m === 'login' ? '登录' : '注册';
        $('#auth-sub').textContent = m === 'login' ? '用手机端账号登录，收藏和歌单会跟着你走' : '注册后可同步收藏、建自己的歌单，登录后即可下载离线';
        $('#nick-wrap').style.display = m === 'register' ? '' : 'none';
        $('#btn-auth').textContent = m === 'login' ? '登录' : '注册并登录';
        const t = $('#toggle-reg');
        if (t) t.textContent = m === 'login' ? '注册一个' : '已有账号，去登录';
      };
      $('#toggle-reg') && $('#toggle-reg').addEventListener('click', () => setMode(mode === 'login' ? 'register' : 'login'));
      $('#btn-auth').addEventListener('click', async () => {
        const username = $('#username').value.trim();
        const password = $('#password').value;
        if (!username || !password) return toast('请输入账号和密码', 'err');
        const btn = $('#btn-auth');
        btn.textContent = '请稍候…'; btn.style.opacity = '.7';
        try {
          const data = mode === 'login'
            ? await api('login', { username, password })
            : await api('register', { username, password, nickname: $('#nick') ? $('#nick').value.trim() : '' });
          saveAuth(data.token, data.user);
          await loadFavIds();
          toast(mode === 'login' ? '登录成功' : '注册成功', 'ok');
          render();
        } catch (e) {
          toast(e.message, 'err');
          btn.textContent = mode === 'login' ? '登录' : '注册并登录'; btn.style.opacity = '1';
        }
      });
      return;
    }

    view.innerHTML = `
      <div class="me-card">
        <div class="ava">${esc((S.user.nickname || S.user.username).slice(0, 1))}</div>
        <div style="flex:1;min-width:0">
          <div class="n">${esc(S.user.nickname || S.user.username)}</div>
          <div class="d">@${esc(S.user.username)} · ${S.user.role === 'admin' ? '管理员' : '普通用户'}</div>
        </div>
      </div>
      <div class="menu">
        <div class="menu-item" data-go="favorites"><div class="ico">♥</div><div>我的收藏</div><div class="val">${S.favIds.size} 首</div></div>
        <div class="menu-item" data-go="downloads"><div class="ico">↓</div><div>我的下载</div><div class="val">${S.downloads.size} 首</div></div>
        <div class="menu-item" data-go="settings"><div class="ico">⚙</div><div>设置</div><div class="val">›</div></div>
      </div>
      <div style="padding:24px 18px"><button class="btn block" id="btn-logout" style="color:#ff8a9a">退出登录</button></div>`;
    $$('.menu-item').forEach((it) => it.addEventListener('click', () => goPage(it.dataset.go)));
    $('#btn-logout').addEventListener('click', () => {
      api('logout', {}, 'POST').catch(() => {});
      clearAuth();
      toast('已退出登录');
      render();
    });
  }

  async function renderFavorites() {
    setHeader('我的收藏', '', () => go('mine'));
    view.innerHTML = `${skeleton(5)}`;
    try {
      const d = await api('favorites');
      S.favIds = new Set(d.list.map((s) => s.id));
      view.innerHTML = `<div class="sec" style="margin-top:10px"><div class="sec-head"><h2>${d.list.length} 首</h2>${d.list.length ? '<span class="more" id="play-all">▶ 播放全部</span>' : ''}</div>
        ${songRows(d.list, '还没有收藏，播放时点♥试试')}</div>`;
      bindRows(d.list);
      const pa = $('#play-all');
      if (pa) pa.addEventListener('click', () => { playFrom(d.list, 0); openPlayer(); });
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }

  async function renderDownloads() {
    setHeader('我的下载', '离线可听', () => go('mine'));
    const nativeMode = !!(engine && engine.kind === 'native');
    let all;
    if (nativeMode) {
      all = Array.from(S.nativeDl.values());
    } else {
      all = await idbAll();
      all.forEach((r) => S.downloads.set(r.id, { id: r.id, title: r.title, artist: r.artist, cover: r.cover, size: r.size }));
    }
    view.innerHTML = `<div class="sec" style="margin-top:10px">
        ${all.length ? all.sort((a, b) => b.savedAt - a.savedAt).map((r, i) => `
          <div class="row" data-dl="${r.id}">
            <div class="cover">${r.cover ? `<img src="${esc(r.cover)}" alt="">` : '♪'}</div>
            <div class="meta"><div class="name">${esc(r.title)}</div>
            <div class="desc">${esc(r.artist)} · ${(r.size / 1024 / 1024).toFixed(1)}MB</div></div>
            <button class="btn" style="height:30px;padding:0 10px;font-size:12px" data-del="${r.id}">删除</button>
          </div>`).join('') : '<div class="empty"><div class="big">↓</div>还没有下载的歌曲<br>在播放页点「下载」即可离线听</div>'}
      </div>`;
    $$('.row[data-dl]').forEach((row) => row.addEventListener('click', async (e) => {
      if (e.target.dataset.del) return;
      if (!S.token) { toast('登录后才能播放离线歌曲', 'err'); go('mine'); return; }
      const list = all.map((r) => ({ id: r.id, title: r.title, artist: r.artist, album: r.album || '', cover: r.cover, duration: r.duration, lyric: r.lyric || '', url: '' }));
      const idx = all.findIndex((r) => String(r.id) === row.dataset.dl);
      await playFrom(list, idx);
      openPlayer();
    }));
    $$('[data-del]').forEach((b) => b.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.del);
      if (nativeMode) {
        const rec = S.nativeDl.get(id);
        try {
          const Filesystem = window.Capacitor.Plugins.Filesystem;
          if (rec && rec.path) await Filesystem.deleteFile({ path: rec.path, directory: 'DATA' });
        } catch (err) { /* ignore */ }
        S.nativeDl.delete(id);
        saveNativeDownloads();
      } else {
        await idbDel(id);
        S.downloads.delete(id);
      }
      toast('已删除');
      renderDownloads();
    }));
  }

  /* ---------------- 设置 ---------------- */
  function renderSettings() {
    setHeader('设置', '', () => { if (S.user) go('mine'); else render(); });
    const kernel = engine && engine.kind === 'native' ? '原生播放器 · 支持后台/锁屏' : '网页播放器 · 仅前台';
    view.innerHTML = `
      <div class="panel" style="margin-top:10px">
        <div class="field"><label>账号</label><div class="kv">${S.user ? esc(S.user.nickname || S.user.username) : '未登录'}</div></div>
        <div class="field"><label>离线歌曲</label><div class="kv">${S.downloads.size} 首</div></div>
        <div class="field" style="margin-bottom:0"><label>播放内核</label><div class="kv">${kernel}</div></div>
      </div>
      ${S.user ? `<div class="menu" style="margin-top:16px">
        <div class="menu-item" data-go="password"><div class="ico">🔒</div><div>修改密码</div><div class="val">›</div></div>
      </div>` : ''}
      <div class="panel" style="margin-top:16px">
        <button class="btn block" id="btn-clear-dl">清除全部离线缓存</button>
      </div>`;
    if (S.user) {
      const it = view.querySelector('.menu-item[data-go="password"]');
      if (it) it.addEventListener('click', () => goPage('password'));
    }
    $('#btn-clear-dl').addEventListener('click', async () => {
      if (engine && engine.kind === 'native') {
        const Filesystem = window.Capacitor.Plugins.Filesystem;
        for (const rec of S.nativeDl.values()) {
          try { await Filesystem.deleteFile({ path: rec.path, directory: 'DATA' }); } catch (err) { /* ignore */ }
        }
        S.nativeDl.clear();
        saveNativeDownloads();
      } else {
        const all = await idbAll();
        for (const r of all) await idbDel(r.id);
        S.downloads.clear();
        blobUrls.forEach((u) => URL.revokeObjectURL(u));
        blobUrls.clear();
      }
      toast('离线缓存已清空', 'ok');
      renderSettings();
    });
  }

  /* ---------------- 修改密码 ---------------- */
  function renderPassword() {
    setHeader('修改密码', '', () => goPage('settings'));
    if (!S.user) {
      view.innerHTML = '<div class="empty">请先登录</div>';
      return;
    }
    view.innerHTML = `
      <div class="panel" style="margin-top:12px">
        <div class="field"><label>原密码</label><input class="input" id="p-old" type="password" autocomplete="current-password" placeholder="当前使用的密码"></div>
        <div class="field"><label>新密码</label><input class="input" id="p-new" type="password" autocomplete="new-password" placeholder="至少 6 位"><div class="hint">改完后其它设备上的登录会失效，需要用新密码重新登录。</div></div>
        <div class="field"><label>确认新密码</label><input class="input" id="p-new2" type="password" autocomplete="new-password" placeholder="再输入一次"></div>
        <button class="btn accent block" id="btn-pwd">保存新密码</button>
      </div>`;
    $('#btn-pwd').addEventListener('click', async () => {
      const oldPwd = $('#p-old').value;
      const newPwd = $('#p-new').value;
      const again = $('#p-new2').value;
      if (!oldPwd) return toast('请输入原密码', 'err');
      if (newPwd.length < 6) return toast('新密码至少 6 位', 'err');
      if (newPwd !== again) return toast('两次输入的新密码不一致', 'err');
      if (newPwd === oldPwd) return toast('新密码不能和原密码相同', 'err');
      const btn = $('#btn-pwd');
      btn.textContent = '保存中…'; btn.style.opacity = '.7';
      try {
        const d = await api('profile', { old_password: oldPwd, new_password: newPwd }, 'POST');
        if (d && d.token) {
          S.token = d.token;
          localStorage.setItem(K.token, d.token);
        }
        toast('密码已修改', 'ok');
        goPage('settings');
      } catch (e) {
        btn.textContent = '保存新密码'; btn.style.opacity = '1';
        toast(e.message, 'err');
      }
    });
  }

  function renderPage() {
    const { name, param } = S.page;
    if (name === 'playlist') return renderPlaylistDetail(param);
    if (name === 'allSongs') return renderAllSongs();
    if (name === 'favorites') return renderFavorites();
    if (name === 'downloads') return renderDownloads();
    if (name === 'settings') return renderSettings();
    if (name === 'password') return renderPassword();
    return renderTab();
  }

  /* ---------------- 播放界面交互 ---------------- */
  function openPlayer() {
    const song = currentSong();
    if (!song) return;
    player.classList.add('open');
    requestAnimationFrame(centerLyric);
    syncPlayState();
  }
  function closePlayer() {
    player.classList.remove('open');
    $('#queue-panel').classList.remove('open');
  }

  function renderQueue() {
    $('#queue-count').textContent = `播放列表 · ${S.queue.length} 首`;
    $('#queue-list').innerHTML = S.queue.map((s, i) => `
      <div class="row" data-q="${i}"${i === S.index ? ' style="background:rgba(124,92,255,.14)"' : ''}>
        <div class="cover" style="width:38px;height:38px;flex-basis:38px;border-radius:9px">${s.cover ? `<img src="${esc(s.cover)}" alt="">` : '♪'}</div>
        <div class="meta"><div class="name" style="font-size:13.5px">${esc(s.title)}</div><div class="desc">${esc(s.artist)}</div></div>
        <div class="tail">${fmtTime(s.duration)}</div>
      </div>`).join('');
    $$('#queue-list [data-q]').forEach((row) => row.addEventListener('click', () => {
      S.index = Number(row.dataset.q);
      saveQueue();
      ensureEngine();
      engine.playIndex(S.index);
      $('#queue-panel').classList.remove('open');
    }));
  }

  function bindPlayer() {
    $('#btn-play').addEventListener('click', togglePlay);
    $('#mini-play').addEventListener('click', (e) => { e.stopPropagation(); togglePlay(); });
    $('#mini-next').addEventListener('click', (e) => { e.stopPropagation(); nextSong(); });
    $('#btn-next').addEventListener('click', () => nextSong());
    $('#btn-prev').addEventListener('click', prevSong);
    $('#btn-close-player').addEventListener('click', closePlayer);
    $('#mini').addEventListener('click', openPlayer);
    $('#btn-fav').addEventListener('click', toggleFav);
    $('#btn-download').addEventListener('click', toggleDownload);
    const toggleQueue = () => { $('#queue-panel').classList.toggle('open'); };
    $('#btn-queue').addEventListener('click', toggleQueue);
    $('#btn-more-queue').addEventListener('click', toggleQueue);
    $('#btn-close-queue').addEventListener('click', () => $('#queue-panel').classList.remove('open'));

    /* 一个按钮循环切换：列表循环 → 单曲循环 → 随机播放 */
    $('#btn-mode').addEventListener('click', cycleMode);

    /* 进度条拖动 */
    const bar = $('#progress');
    const seekTo = (clientX) => {
      const rect = bar.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const dur = S.duration || (currentSong() || {}).duration || 0;
      ensureEngine();
      if (dur) engine.seek(ratio * dur);
      paintProgress({ position: ratio * dur, duration: dur });
    };
    bar.addEventListener('pointerdown', (e) => {
      seeking = true;
      bar.setPointerCapture(e.pointerId);
      seekTo(e.clientX);
    });
    bar.addEventListener('pointermove', (e) => { if (seeking) seekTo(e.clientX); });
    bar.addEventListener('pointerup', (e) => {
      seeking = false;
      try { bar.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    bar.addEventListener('pointercancel', () => { seeking = false; });

    ensureEngine();
    applyMode(S.mode, true);
  }

  function paintProgress(st) {
    st = st || (engine ? engine.getState() : {}) || {};
    const cur = st.position || 0;
    const dur = st.duration || S.duration || (currentSong() || {}).duration || 0;
    S.position = cur;
    if (dur) S.duration = dur;
    const ratio = dur ? Math.min(1, cur / dur) : 0;
    $('#fill').style.width = (ratio * 100) + '%';
    $('#knob').style.left = (ratio * 100) + '%';
    $('#mini-prog').style.width = (ratio * 100) + '%';
    $('#t-cur').textContent = fmtTime(cur);
    if (dur) $('#t-dur').textContent = fmtTime(dur);
  }

  function bindTabs() {
    $$('#tabbar .tab').forEach((t) => t.addEventListener('click', () => go(t.dataset.tab)));
    $('#btn-settings').addEventListener('click', () => goPage('settings'));
    $('#btn-back').addEventListener('click', () => backHandler && backHandler());
  }

  /* 从后台回到前台时，用原生服务的最新进度校准界面 */
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && engine && engine.syncState) engine.syncState();
  });

  /* ---------------- 启动 ---------------- */
  bindPlayer();
  bindTabs();
  bindSheet();
  restoreQueue();

  if (!S.api) {
    S.booted = false;
    renderSetup(true);
  } else {
    bootstrap()
      .then(async () => {
        S.booted = true;
        if (!(engine && engine.kind === 'native')) {
          const all = await idbAll();
          all.forEach((r) => S.downloads.set(r.id, { id: r.id, title: r.title, artist: r.artist, cover: r.cover, size: r.size }));
        }
        render();
        if (S.queue.length) {
          const prepared = await withPlayUrls(S.queue);
          await engine.setQueue(prepared, S.index, { autoplay: false });
          applyTrackUI(S.index);
          paintProgress({ position: 0, duration: (currentSong() || {}).duration || 0 });
          mini.classList.add('show');
        }
      })
      .catch((e) => {
        S.booted = false;
        renderSetup(false);
        toast(e.message, 'err');
      });
  }
})();
