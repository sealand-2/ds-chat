/* 后台保活：流式请求进行中播放一段完全静音的循环音频。
   iOS 在切到后台/锁屏时会冻结页面；正在播放音频的页面不会被冻结，请求和读流可继续。
   如果不想用：localStorage 里设 chat-demo:bgkeepalive = '0' 即可关闭。 */
(function () {
  'use strict';
  if (window.__dsKeepAlive) return;
  window.__dsKeepAlive = true;

  var API_RE = /(api\.deepseek\.com|chat\/completions|\/messages)/;
  var active = 0;
  var audio = null;
  var unlocked = false;

  function disabled() {
    try { return localStorage.getItem('chat-demo:bgkeepalive') === '0'; } catch (e) { return false; }
  }

  function silentSrc() {
    try {
      var sr = 8000, n = sr;
      var buf = new ArrayBuffer(44 + n), v = new DataView(buf);
      function w(o, s) { for (var i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); }
      w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, sr, true); v.setUint32(28, sr, true);
      v.setUint16(32, 1, true); v.setUint16(34, 8, true);
      w(36, 'data'); v.setUint32(40, n, true);
      for (var j = 0; j < n; j++) v.setUint8(44 + j, 128);
      return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
    } catch (e) { return ''; }
  }

  function getAudio() {
    if (audio) return audio;
    var u = silentSrc();
    if (!u) return null;
    try {
      audio = new Audio(u);
      audio.loop = true;
      audio.preload = 'auto';
      audio.setAttribute('playsinline', '');
      audio.setAttribute('webkit-playsinline', '');
    } catch (e) { audio = null; }
    return audio;
  }

  /* 静音循环本身会被 iOS 当成一次"媒体播放"：抢系统音频会话、把正在听的歌切走。
     Safari 16.4+ 有 navigator.audioSession，标成 ambient（混音、不独占）就不打断别的 App。
     不支持的老系统上退回原来的行为。 */
  function setSession(ambient) {
    try {
      var s = navigator.audioSession;
      if (!s) return;
      var want = ambient ? 'ambient' : 'auto';
      if (s.type !== want) s.type = want;
    } catch (e) {}
  }

  function start() {
    active++;
    if (active !== 1 || disabled()) return;
    var a = getAudio();
    if (!a) return;
    /* 前台时页面不会被冻结，根本不需要出声保活：直接不播，
       这样既不抢音频会话，也不会在「正在播放」里冒充一个 0:01 的音频。
       真正切到后台时由 visibilitychange 接手。 */
    if (!document.hidden) return;
    setSession(true);
    try {
      var p = a.play();
      if (p && p.catch) p.catch(function () {});
    } catch (e) {}
  }

  function stop() {
    active = Math.max(0, active - 1);
    if (active !== 0) return;
    if (audio) { try { audio.pause(); } catch (e) {} }
    setSession(false);
  }

  /* iOS 要求 play() 发生在用户手势里。第一次触摸时先播一下再暂停，等于把元素"解锁"。 */
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    var a = getAudio();
    if (!a) return;
    setSession(true);
    try {
      var p = a.play();
      if (p && p.then) {
        p.then(function () {
          if (active === 0) { try { a.pause(); } catch (e) {}; setSession(false); }
        }, function () { setSession(false); });
      }
    } catch (e) {}
  }
  try {
    ['touchend', 'click', 'keydown'].forEach(function (ev) {
      document.addEventListener(ev, unlock, { capture: true, passive: true });
    });
  } catch (e) {}

  /* 切后台才保活：隐藏时把静音循环点起来，回前台立刻停掉。 */
  document.addEventListener('visibilitychange', function () {
    if (!audio) return;
    if (document.hidden) {
      if (active > 0 && !disabled()) {
        setSession(true);
        try {
          var p = audio.play();
          if (p && p.catch) p.catch(function () {});
        } catch (e) {}
      }
    } else {
      try { audio.pause(); } catch (e) {}
      setSession(false);
    }
  });

  var of = window.fetch.bind(window);
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    var method = ((init && init.method) || (input && input.method) || 'POST').toUpperCase();
    var body = init && init.body;
    var isStream = method === 'POST' && API_RE.test(url) && typeof body === 'string' &&
      /"stream"\s*:\s*true/.test(body);
    if (!isStream) return of(input, init);

    start();
    return of(input, init).then(function (res) {
      var ct = (res.headers && res.headers.get('content-type')) || '';
      if (!res.body || ct.indexOf('text/event-stream') < 0) { stop(); return res; }
      var reader = res.body.getReader();
      var ended = false;
      function finish() { if (ended) return; ended = true; stop(); }
      var s = new ReadableStream({
        pull: function (ctrl) {
          return reader.read().then(function (r) {
            if (r.done) { finish(); try { ctrl.close(); } catch (e) {} return; }
            ctrl.enqueue(r.value);
          }, function (err) {
            finish();
            try { ctrl.error(err); } catch (e) {}
          });
        },
        cancel: function (reason) {
          finish();
          try { reader.cancel(reason); } catch (e) {}
        }
      });
      return new Response(s, { status: res.status, statusText: res.statusText, headers: res.headers });
    }, function (err) {
      stop();
      throw err;
    });
  };
})();
