/* 播放内核：原生（后台播放）优先，浏览器自动降级到 HTML5 音频
 * 统一接口：
 *   kind: 'native' | 'web'
 *   setQueue(list, index, {autoplay}) -> Promise
 *   playIndex(i) / play() / pause() / toggle() / seek(sec) / next() / previous()
 *   setRepeat('list'|'one'|'off') / setShuffle(bool) / getState() / destroy()
 */
(function () {
  'use strict';

  const Cap = window.Capacitor || {};
  const plugin = (Cap.Plugins && Cap.Plugins.BackgroundAudio) || null;
  const isNative = !!(plugin && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());

  const mult = (s) => (s == null ? '' : String(s));

  /* ---------------- 原生内核 ---------------- */
  function createNative(host) {
    let queue = [];
    let index = -1;
    let repeat = 'list';
    let shuffle = false;
    let state = { playing: false, position: 0, duration: 0 };
    const listeners = [];
    let disposed = false;

    const mapSong = (s) => ({
      id: Number(s.id) || 0,
      title: mult(s.title),
      artist: mult(s.artist),
      album: mult(s.album),
      cover: mult(s.cover),
      url: mult(s.playUrl || s.url),
      duration: Number(s.duration) || 0,
    });

    const push = () => plugin.setQueue({
      songs: queue.map(mapSong),
      index: Math.max(0, index),
      repeatMode: repeat,
      shuffle,
    });

    Promise.resolve(plugin.addListener('stateChange', (e) => {
      state = {
        playing: !!e.isPlaying,
        position: Number(e.position) || 0,
        duration: Number(e.duration) || 0,
      };
      host.onState(state);
    })).catch(() => {});

    Promise.resolve(plugin.addListener('trackChange', (e) => {
      const i = Number(e.index);
      if (!Number.isFinite(i) || i < 0 || i >= queue.length) return;
      index = i;
      state.position = 0;
      host.onTrack(i, { autoplay: e.auto === undefined ? true : !!e.auto });
    })).catch(() => {});

    Promise.resolve(plugin.addListener('playbackError', (e) => {
      host.onError((e && e.message) || '原生播放失败');
    })).catch(() => {});

    return {
      kind: 'native',
      async setQueue(list, idx, opts = {}) {
        queue = list.slice();
        index = Math.max(0, Math.min(idx || 0, queue.length - 1));
        await plugin.setQueue({
          songs: queue.map(mapSong),
          index,
          repeatMode: repeat,
          shuffle,
          autoplay: opts.autoplay !== false,
        });
        if (opts.autoplay !== false) state.playing = true;
      },
      async playIndex(i) {
        index = i;
        await plugin.playIndex({ index: i });
      },
      play() { return plugin.play(); },
      pause() { return plugin.pause(); },
      toggle() { return state.playing ? plugin.pause() : plugin.play(); },
      seek(sec) { return plugin.seek({ position: Math.max(0, sec) }); },
      next() { return plugin.next(); },
      previous() { return plugin.previous(); },
      setRepeat(mode) { repeat = mode; return plugin.setRepeatMode({ mode }); },
      setShuffle(on) { shuffle = !!on; return plugin.setShuffle({ enabled: shuffle }); },
      getState() { return state; },
      async syncState() {
        try {
          const s = await plugin.getState();
          state = {
            playing: !!s.isPlaying,
            position: Number(s.position) || 0,
            duration: Number(s.duration) || 0,
          };
          host.onState(state);
        } catch (e) { /* ignore */ }
      },
      refresh() { return push().catch(() => {}); },
      destroy() {
        if (disposed) return;
        disposed = true;
        listeners.forEach((l) => l && l.remove && l.remove());
        plugin.stop().catch(() => {});
      },
    };
  }

  /* ---------------- 网页内核（HTML5 Audio） ---------------- */
  function createWeb(host) {
    const el = document.getElementById('audio');
    let queue = [];
    let index = -1;
    let repeat = 'list';
    let shuffle = false;
    let lastDuration = 0;
    let fallbackTimer = null;

    const emit = () => host.onState({
      playing: !el.paused && !el.ended,
      position: el.currentTime || 0,
      duration: el.duration && isFinite(el.duration) ? el.duration : lastDuration,
    });

    function nextIndex(auto) {
      if (!queue.length) return -1;
      if (repeat === 'one' && auto) return index;
      if (shuffle && queue.length > 1) {
        let n = index;
        while (n === index) n = Math.floor(Math.random() * queue.length);
        return n;
      }
      if (index >= queue.length - 1) return repeat === 'off' ? -1 : 0;
      return index + 1;
    }

    /* 自动播放被浏览器拦下不算错误：挂起，等用户下一次触摸再续播 */
    let resumeOnGesture = false;
    const armGestureResume = () => {
      if (resumeOnGesture) return;
      resumeOnGesture = true;
      const resume = () => {
        document.removeEventListener('touchstart', resume, true);
        document.removeEventListener('click', resume, true);
        resumeOnGesture = false;
        if (el.paused) el.play().catch(() => {});
      };
      document.addEventListener('touchstart', resume, true);
      document.addEventListener('click', resume, true);
    };

    function load(i, autoplay) {
      const item = queue[i];
      if (!item) return;
      index = i;
      lastDuration = Number(item.duration) || 0;
      el.src = item.playUrl || item.url;
      host.onTrack(i, { autoplay });
      if (autoplay) {
        const p = el.play();
        if (p && p.catch) p.catch((err) => {
          const name = (err && err.name) || '';
          if (name === 'NotAllowedError') { armGestureResume(); emit(); return; }
          if (name === 'AbortError') return;   // 切歌打断，不用提示
          host.onError('播放失败：' + ((queue[index] && queue[index].title) || '') + '（音源可能已失效）');
        });
      }
    }

    /* 播放进度兜底：部分 WebView 的 timeupdate 频率很低 */
    const startTimer = () => {
      stopTimer();
      fallbackTimer = setInterval(() => { if (!el.paused) emit(); }, 500);
    };
    const stopTimer = () => { if (fallbackTimer) { clearInterval(fallbackTimer); fallbackTimer = null; } };

    el.addEventListener('play', () => { host.onState({ playing: true, position: el.currentTime || 0, duration: el.duration || lastDuration }); startTimer(); });
    el.addEventListener('pause', () => { emit(); stopTimer(); });
    el.addEventListener('loadedmetadata', emit);
    el.addEventListener('timeupdate', emit);
    el.addEventListener('playing', emit);
    el.addEventListener('error', () => {
      const s = queue[index];
      const code = el.error && el.error.code;
      // 4 = MEDIA_ELEMENT_ERROR: 源不可用（404/失效外链最常见）
      const why = code === 4 ? '音源打不开，外链可能已失效' : (code === 3 ? '音频解码失败' : '音源异常');
      host.onError('播放失败：' + (s ? s.title : '') + '，' + why);
    });
    el.addEventListener('ended', () => {
      const i = nextIndex(true);
      if (i < 0) { emit(); return; }
      if (i === index) { el.currentTime = 0; el.play().catch(() => {}); return; }
      load(i, true);
    });

    return {
      kind: 'web',
      async setQueue(list, idx, opts = {}) {
        queue = list.slice();
        const start = Math.max(0, Math.min(idx || 0, queue.length - 1));
        if (opts.autoplay) load(start, true);
        else {
          index = start;
          lastDuration = Number(queue[start] && queue[start].duration) || 0;
          host.onTrack(start, { autoplay: false });
        }
      },
      async playIndex(i) { load(i, true); },
      play() {
        if (!el.getAttribute('src') && queue[index]) { load(index, true); return Promise.resolve(); }
        const p = el.play();
        return p && p.catch ? p.catch(() => host.onError('播放失败，请检查音频地址')) : Promise.resolve();
      },
      pause() { el.pause(); return Promise.resolve(); },
      toggle() { if (el.paused) return this.play(); el.pause(); return Promise.resolve(); },
      seek(sec) { try { el.currentTime = Math.max(0, sec); } catch (e) { /* ignore */ } return Promise.resolve(); },
      next() { const i = nextIndex(false); if (i >= 0) load(i, true); return Promise.resolve(); },
      previous() {
        if (el.currentTime > 4) { el.currentTime = 0; return Promise.resolve(); }
        const i = index <= 0 ? queue.length - 1 : index - 1;
        if (i >= 0) load(i, true);
        return Promise.resolve();
      },
      setRepeat(mode) { repeat = mode; return Promise.resolve(); },
      setShuffle(on) { shuffle = !!on; return Promise.resolve(); },
      async syncState() { emit(); },
      getState() {
        return {
          playing: !el.paused && !el.ended,
          position: el.currentTime || 0,
          duration: el.duration && isFinite(el.duration) ? el.duration : lastDuration,
        };
      },
      async refresh() {
        if (index >= 0 && queue[index]) load(index, !el.paused);
      },
      destroy() { stopTimer(); el.pause(); el.removeAttribute('src'); },
    };
  }

  window.MusicPlayer = {
    nativeAvailable: isNative,
    create(host) {
      try {
        return isNative ? createNative(host) : createWeb(host);
      } catch (e) {
        console.warn('[player] 原生内核初始化失败，回退 H5', e);
        return createWeb(host);
      }
    },
  };
})();
