/* DS Chat 分享卡片 —— 把当前对话渲染成图片，支持系统分享/保存/复制
 * 思路：不依赖易变的 DOM 类名。
 *  1) 拦截 fetch/XHR，拿到发给 API 的 messages（最可靠的整段对话）
 *  2) 拦截流式响应，累计最后一条助手回复
 *  3) 兜底：从 DOM 里的 .ds-assistant-message-main-content 取助手内容
 */
(function () {
  'use strict';
  if (window.dsShare) return;

  var VERSION = '1';
  var LOG = { history: [], pending: '', lastAt: 0 };

  /* ---------------- 1. 抓取对话 ---------------- */
  function isChatUrl(u) { return typeof u === 'string' && /chat\/completions|\/completions/.test(u); }

  function recordBody(bodyStr, url) {
    if (!isChatUrl(url) || typeof bodyStr !== 'string') return;
    try {
      var b = JSON.parse(bodyStr);
      if (Array.isArray(b.messages) && b.messages.length) {
        LOG.history = b.messages.filter(function (m) { return m && m.role && m.role !== 'system'; })
          .map(function (m) {
            var c = m.content;
            if (Array.isArray(c)) c = c.map(function (p) { return p && p.text ? p.text : ''; }).join('');
            return { role: m.role, content: String(c == null ? '' : c) };
          });
        LOG.pending = '';
        LOG.lastAt = Date.now();
      }
    } catch (e) { /* ignore */ }
  }

  function tapResponse(res) {
    try {
      var clone = res.clone();
      if (!clone.body || !clone.body.getReader) return;
      var reader = clone.body.getReader();
      var dec = new TextDecoder('utf-8');
      var buf = '';
      (function pump() {
        reader.read().then(function (r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var lines = buf.split('\n');
          buf = lines.pop();
          lines.forEach(function (line) {
            line = line.trim();
            if (!line || line.indexOf('data:') !== 0) return;
            var data = line.slice(5).trim();
            if (!data || data === '[DONE]') return;
            try {
              var j = JSON.parse(data);
              var d = j.choices && j.choices[0] && (j.choices[0].delta || j.choices[0].message);
              if (d) {
                if (d.content) LOG.pending += d.content;
                if (d.reasoning_content) LOG.pending += ''; // 思考过程不计入分享
              }
            } catch (e) { /* ignore */ }
          });
          pump();
        }).catch(function () { /* ignore */ });
      })();
    } catch (e) { /* ignore */ }
  }

  var _fetch = window.fetch;
  if (_fetch) {
    window.fetch = function (input, init) {
      try {
        var url = (typeof input === 'string') ? input : (input && input.url) || '';
        if (init && init.body) recordBody(typeof init.body === 'string' ? init.body : '', url);
      } catch (e) { /* ignore */ }
      var p = _fetch.apply(this, arguments);
      try {
        var u2 = (typeof input === 'string') ? input : (input && input.url) || '';
        if (isChatUrl(u2) && p && p.then) p.then(function (res) { tapResponse(res); }).catch(function () {});
      } catch (e) { /* ignore */ }
      return p;
    };
  }

  var _open = XMLHttpRequest.prototype.open, _send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, u) { this.__dsUrl = u; return _open.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function (body) {
    try { if (body) recordBody(typeof body === 'string' ? body : '', this.__dsUrl); } catch (e) { /* ignore */ }
    return _send.apply(this, arguments);
  };

  /* ---------------- 2. 归一化对话 ---------------- */
  function fromDom() {
    var nodes = [].slice.call(document.querySelectorAll('.ds-assistant-message-main-content'));
    if (!nodes.length) return [];
    var out = [];
    nodes.forEach(function (n, idx) {
      var txt = (n.innerText || n.textContent || '').trim();
      if (txt) out.push({ role: 'assistant', content: txt });
    });
    return out;
  }

  function sq(s) {
    return String(s || '').replace(/\s+/g, '').slice(0, 4000);
  }

  /* 只取某一条回答（连同它上面的提问） */
  function pickOne(msgs, text) {
    var t = sq(text);
    if (!t) return null;
    for (var i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].role !== 'assistant') continue;
      var c = sq(msgs[i].content);
      if (c !== t && c.indexOf(t) !== 0 && t.indexOf(c) !== 0) continue;
      var q = null;
      for (var j = i - 1; j >= 0; j--) {
        if (msgs[j].role === 'user') { q = msgs[j]; break; }
      }
      return q ? [q, msgs[i]] : [msgs[i]];
    }
    return null;
  }

  function modelName() {
    try {
      var m = localStorage.getItem('chat-demo:model') || '';
      if (m) return m;
      var raw = localStorage.getItem('chat-demo:models') || '';
      if (raw) { var arr = JSON.parse(raw); if (arr && arr[0]) return String(arr[0]); }
    } catch (e) {}
    return 'DeepSeek';
  }

  function normalize() {
    var msgs = LOG.history.slice();
    if (LOG.pending) {
      if (msgs.length && msgs[msgs.length - 1].role === 'assistant') msgs[msgs.length - 1].content += LOG.pending;
      else msgs.push({ role: 'assistant', content: LOG.pending });
    }
    if (!msgs.length) {
      var d = fromDom();
      if (d.length) msgs = d;
    } else if (!LOG.pending) {
      // 请求已结束但没有流式捕获（可能走 XHR）：用最后一条助手 DOM 文本补齐
      var last = document.querySelector('.ds-assistant-message-main-content');
      var t = last ? (last.innerText || '').trim() : '';
      var prev = msgs[msgs.length - 1];
      if (t && (!prev || prev.role !== 'assistant' || t.length > (prev.content || '').length)) {
        if (prev && prev.role === 'assistant') prev.content = t;
        else msgs.push({ role: 'assistant', content: t });
      }
    }
    // 只保留用户与助手，过滤 system/tool
    msgs = msgs.filter(function (m) { return m.role === 'user' || m.role === 'assistant'; });
    return msgs.filter(function (m) { return (m.content || '').trim(); });
  }

  /* ---------------- 2.5 完整对话（IndexedDB 会话库） ----------------
     请求体里的历史会被「长对话滚动摘要」裁掉、页面又会虚拟滚动，
     所以分享列表改为优先读本地会话库，拿到整段对话。            */
  var FULL = null, FULL_P = null;

  function idbOpen() {
    return new Promise(function (resolve) {
      var req;
      try { req = indexedDB.open('chat-demo'); } catch (e) { return resolve(null); }
      req.onerror = function () { resolve(null); };
      req.onblocked = function () { resolve(null); };
      req.onsuccess = function () { resolve(req.result); };
    });
  }

  function sessionMsgs(s) {
    var out = [];
    ((s && s.messages) || []).forEach(function (m) {
      if (!m) return;
      if (m.role === 'user') {
        var c = String(m.content == null ? '' : m.content).trim();
        if (c) out.push({ role: 'user', content: c });
      } else if (m.role === 'assistant') {
        var parts = [];
        (m.blocks || []).forEach(function (b) {
          if (!b) return;
          if (b.type === 'code' && b.content) parts.push('```' + (b.lang || '') + '\n' + b.content + '\n```');
          else if (typeof b.text === 'string' && b.text.trim()) parts.push(b.text.trim());
        });
        var text = parts.join('\n\n').trim();
        if (text) out.push({ role: 'assistant', content: text });
      }
    });
    return out;
  }

  function pickSession(all) {
    if (!all || !all.length) return null;
    var nodes = document.querySelectorAll('.ds-assistant-message-main-content');
    var tail = nodes.length ? (nodes[nodes.length - 1].innerText || '').trim() : '';
    var probe = tail.slice(0, 24);
    var best = null, bestScore = -1;
    all.forEach(function (s) {
      var ms = (s && s.messages) || [];
      var score = ms.length * 0.001;
      var lastAi = null;
      for (var i = ms.length - 1; i >= 0; i--) { if (ms[i] && ms[i].role === 'assistant') { lastAi = ms[i]; break; } }
      var t = lastAi ? ((lastAi.blocks || [])[0] || {}).text || '' : '';
      if (probe && t && (t.indexOf(probe) >= 0 || probe.indexOf(t.slice(0, 24)) >= 0)) score += 1000;
      if (score > bestScore) { bestScore = score; best = s; }
    });
    return best;
  }

  function loadFull() {
    if (FULL) return Promise.resolve(FULL);
    if (FULL_P) return FULL_P;
    FULL_P = idbOpen().then(function (db) {
      if (!db) return null;
      if (!db.objectStoreNames.contains('sessions')) { try { db.close(); } catch (e) {} return null; }
      return new Promise(function (resolve) {
        var tx, rq;
        try { tx = db.transaction('sessions', 'readonly'); rq = tx.objectStore('sessions').getAll(); }
        catch (e) { try { db.close(); } catch (e2) {} return resolve(null); }
        rq.onerror = function () { try { db.close(); } catch (e) {} resolve(null); };
        rq.onsuccess = function () { var all = rq.result || []; try { db.close(); } catch (e) {} resolve(all); };
      });
    }).then(function (all) {
      var s = pickSession(all);
      var list = s ? sessionMsgs(s) : [];
      if (list.length) FULL = list;
      return FULL;
    }).catch(function () { return FULL; });
    return FULL_P;
  }

  /* 会话库里的最后一条可能还没落库：用请求历史/DOM 的更新内容补齐尾巴 */
  function mergeTail(list) {
    var out = list.slice();
    var hist = normalize();
    if (!hist.length) return out;
    var hLast = hist[hist.length - 1];
    var oLast = out[out.length - 1];
    if (!oLast) return hist;
    if (hLast.role === 'assistant' && oLast.role !== 'assistant') out.push(hLast);
    else if (hLast.role === 'assistant' && oLast.role === 'assistant' && hLast.content.length > oLast.content.length) out[out.length - 1] = hLast;
    return out;
  }

  function collectAll() {
    return loadFull().then(function (list) {
      if (list && list.length) return mergeTail(list);
      return normalize();
    }).catch(function () { return normalize(); });
  }

  /* ---------------- 3. 文本排版 ---------------- */
  var FONT = '-apple-system, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';
  var MONO = 'ui-monospace, Menlo, "SF Mono", Consolas, monospace';

  function stripMd(s) {
    return String(s)
      .replace(/```[\s\S]*?```/g, function (m) { return m.replace(/```[a-zA-Z]*\n?/g, ''); })
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '· ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function wrap(ctx, text, maxW) {
    var lines = [];
    var paras = String(text).split('\n');
    paras.forEach(function (para) {
      if (!para) { lines.push(''); return; }
      var line = '';
      var tokens = para.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]|[^\s\u4e00-\u9fff]+|\s+/g) || [para];
      tokens.forEach(function (tk) {
        if (ctx.measureText(line + tk).width <= maxW) { line += tk; return; }
        if (line) { lines.push(line); }
        if (ctx.measureText(tk).width > maxW) {
          var cur = '';
          for (var i = 0; i < tk.length; i++) {
            if (ctx.measureText(cur + tk[i]).width > maxW) { lines.push(cur); cur = tk[i]; }
            else cur += tk[i];
          }
          line = cur;
        } else line = tk;
      });
      if (line) lines.push(line);
    });
    // 避头尾：行首禁则标点回挂到上一行
    var NOSTART = '。，、；：？！）］｝」』】》〉·…～';
    for (var i = 1; i < lines.length; i++) {
      while (lines[i] && lines[i].length && NOSTART.indexOf(lines[i][0]) >= 0) {
        lines[i - 1] += lines[i][0];
        lines[i] = lines[i].slice(1);
      }
    }
    return lines;
  }

  /* ---------------- 4. 渲染卡片 ---------------- */
  var W = 392, PAD = 20, GAP = 14, LH = 24, FS = 15;

  function layout(messages, opts) {
    var c = document.createElement('canvas');
    var ctx = c.getContext('2d');
    ctx.font = FS + 'px ' + FONT;
    var maxBubble = W - PAD * 2 - 34;
    var blocks = [];
    var title = '';
    var budget = opts.budget || 9000;
    var used = 0, truncated = 0;

    messages.forEach(function (m, idx) {
      var role = m.role === 'user' ? 'user' : 'assistant';
      var text = stripMd(m.content);
      if (!title && role === 'user') title = text.split('\n')[0].slice(0, 22);
      if (used >= budget) { truncated++; return; }
      if (text.length > budget - used) { text = text.slice(0, Math.max(200, budget - used)) + ' …'; }
      used += text.length;
      var pad = 12, inner = maxBubble - pad * 2;
      var lines = wrap(ctx, text, inner);
      var hh = 0;
      lines.forEach(function (l) { hh += l ? LH : Math.round(LH * 0.42); });
      var h = hh + pad * 2;
      blocks.push({ role: role, lines: lines, h: h, topGap: role === 'assistant' ? 16 : 0, w: Math.min(maxBubble, Math.max.apply(null, lines.concat(['']).map(function (l) { return ctx.measureText(l).width; }).concat([40])) + pad * 2) , pad: pad, first: idx === 0 });
    });
    return { blocks: blocks, title: title || '对话分享', truncated: truncated };
  }

  function roundRect(ctx, x, y, w, h, r) {
    var rr = Array.isArray(r) ? r : [r, r, r, r];
    ctx.beginPath();
    ctx.moveTo(x + rr[0], y);
    ctx.lineTo(x + w - rr[1], y); ctx.quadraticCurveTo(x + w, y, x + w, y + rr[1]);
    ctx.lineTo(x + w, y + h - rr[2]); ctx.quadraticCurveTo(x + w, y + h, x + w - rr[2], y + h);
    ctx.lineTo(x + rr[3], y + h); ctx.quadraticCurveTo(x, y + h, x, y + h - rr[3]);
    ctx.lineTo(x, y + rr[0]); ctx.quadraticCurveTo(x, y, x + rr[0], y);
    ctx.closePath();
  }

  function render(messages, opts) {
    opts = opts || {};
    var L = layout(messages, opts);
    var headerH = 66, footerH = 74;
    var bodyH = L.blocks.reduce(function (s, b) { return s + b.h + GAP + (b.topGap || 0); }, 0) + (L.truncated ? 30 : 0);
    var H = headerH + bodyH + footerH;
    if (H > 7000) H = 7000;

    var dpr = 2;
    while (dpr > 1 && (H * dpr > 16000 || W * H * dpr * dpr > 16000000)) dpr -= 0.25;
    var cv = document.createElement('canvas');
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    var ctx = cv.getContext('2d');
    ctx.scale(dpr, dpr);

    // 背景
    var g = ctx.createLinearGradient(0, 0, W, H);
    g.addColorStop(0, '#15161a'); g.addColorStop(1, '#0f1013');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);

    // 顶部品牌
    var cx = PAD + 14, cy = 34;
    ctx.beginPath(); ctx.arc(cx, cy, 14, 0, Math.PI * 2);
    ctx.fillStyle = '#4d6bfe'; ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 14px ' + FONT; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('鲸', cx, cy + 1);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f2f2f5'; ctx.font = 'bold 15px ' + FONT;
    ctx.fillText('DS Chat', PAD + 36, 28);
    ctx.fillStyle = '#8a8a95'; ctx.font = '11px ' + FONT;
    // 副标题：模型 · 消息数
    ctx.fillStyle = '#8a8a95'; ctx.font = '11px ' + FONT;
    ctx.fillText((opts.model || 'DeepSeek') + ' · ' + L.blocks.length + ' 条消息' + (opts.page ? ' · ' + opts.page[0] + '/' + opts.page[1] : ''), PAD + 36, 44);

    // 分隔
    ctx.strokeStyle = '#26272e'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(PAD, headerH - 6); ctx.lineTo(W - PAD, headerH - 6); ctx.stroke();

    // 消息
    var y = headerH + 6;
    ctx.textBaseline = 'top';
    L.blocks.forEach(function (b) {
      if (b.topGap) y += b.topGap;
      if (y + b.h > H - footerH) return;
      var x = b.role === 'user' ? (W - PAD - b.w) : PAD;
      ctx.fillStyle = b.role === 'user' ? '#3d5afe' : '#22232a';
      var r = b.role === 'user' ? [16, 16, 4, 16] : [4, 16, 16, 16];
      roundRect(ctx, x, y, b.w, b.h, r); ctx.fill();
      ctx.fillStyle = b.role === 'user' ? '#ffffff' : '#e9e9ef';
      ctx.font = FS + 'px ' + FONT;
      var ty = y + b.pad + 2;
      b.lines.forEach(function (ln) {
        if (ln) ctx.fillText(ln, x + b.pad, ty);
        ty += ln ? LH : Math.round(LH * 0.42);
      });
      y += b.h + GAP;
    });
    if (L.truncated && y < H - footerH) {
      ctx.fillStyle = '#7c7c88'; ctx.font = '12px ' + FONT;
      ctx.fillText('… 后续 ' + L.truncated + ' 条已省略', PAD, y);
    }

    // 底部
    var fy = H - footerH + 16;
    ctx.strokeStyle = '#26272e'; ctx.beginPath(); ctx.moveTo(PAD, fy - 10); ctx.lineTo(W - PAD, fy - 10); ctx.stroke();
    ctx.fillStyle = '#6f6f7a'; ctx.font = '11px ' + FONT;
    var d = new Date();
    var pad2 = function (n) { return n < 10 ? '0' + n : n; };
    var left = '由 DS Chat 生成 · ' + d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    ctx.fillText(left, PAD, fy);
    var host = opts.host || 'sealand-2.github.io/ds-chat';
    var hostFull = host;
    var avail = W - PAD * 2 - ctx.measureText(left).width - 18;
    if (avail > 54) {
      while (host.length > 6 && ctx.measureText(host).width > avail) host = host.slice(0, -1);
      if (host !== hostFull) host = host.slice(0, -1) + '…';
      ctx.textAlign = 'right';
      ctx.fillText(host, W - PAD, fy);
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#55555f'; ctx.font = '10px ' + FONT;
    ctx.fillText('内容由 AI 生成，请仔细甄别', W / 2, fy + 20);
    ctx.textAlign = 'left';

    return cv;
  }

  function toBlob(cv) {
    return new Promise(function (res) {
      if (cv.toBlob) cv.toBlob(function (b) { res(b); }, 'image/png');
      else { var d = cv.toDataURL('image/png'); res(dataURLtoBlob(d)); }
    });
  }
  function dataURLtoBlob(d) {
    var bin = atob(d.split(',')[1]), arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: 'image/png' });
  }

/* ---------------- 5. 分享界面：选择消息 → 链接 / 图片 ---------------- */
  var ov, sheetEl, HEAD, BODY, FOOT, titleEl, backBtn, selAllBtn, selAllDot, curStage = 'picker';
  var footTitle = null, busy = false;
  var allMsgs = [], sel = [], blob = null, blobs = [], shareUrl = '', currentText = '';
  var LINK_LIMIT = 12000;   // 链接过长会被聊天软件截断，超了就砍最早的消息

  function mk(tag, css, txt) {
    var n = document.createElement(tag);
    if (css) n.style.cssText = css;
    if (txt != null) n.textContent = txt;
    return n;
  }

  function toast(msg) {
    var t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(30,31,38,.96);color:#fff;padding:9px 14px;border-radius:10px;font-size:13px;z-index:99999;box-shadow:0 6px 24px rgba(0,0,0,.4);max-width:80%;text-align:center';
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 1800);
  }

  /* ---- 链接编码：base64url(gzip(json)) ---- */
  function b64u(bytes) {
    var s = '', CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function gzipBytes(bytes) {
    return new Promise(function (res, rej) {
      try {
        var stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
        new Response(stream).arrayBuffer().then(function (ab) {
          res(new Uint8Array(ab));
        }, rej);
      } catch (e) { rej(e); }
    });
  }

  function shareDir() {
    return location.origin + location.pathname.replace(/[^/]*$/, '');
  }

  function encMsgs(msgs, omitted) {
    var json = JSON.stringify({
      v: 1,
      m: modelName(),
      s: location.host,
      t: Date.now(),
      o: omitted || 0,
      x: msgs.map(function (m) { return [m.role === 'user' ? 'u' : 'a', m.content]; })
    });
    var bytes = new TextEncoder().encode(json);
    var p = (typeof CompressionStream === 'function')
      ? gzipBytes(bytes).then(function (gz) { return '1' + b64u(gz); },
                              function () { return '0' + b64u(bytes); })
      : Promise.resolve('0' + b64u(bytes));
    return p;
  }

  function makeLink(msgs, omitted) {
    return encMsgs(msgs, omitted).then(function (body) {
      return { url: shareDir() + 'share.html#s=' + body, size: body.length, gz: body.charAt(0) === '1', msgs: msgs, omitted: omitted || 0 };
    });
  }

  /* 太长就丢最早的消息，保证链接能被大多数聊天软件完整传递 */
  function makeFitted(msgs, omitted, depth) {
    return makeLink(msgs, omitted).then(function (r) {
      r.long = r.size > LINK_LIMIT;
      return r;
    });
  }

  /* 用户主动点「精简链接」才丢最早的消息，直到长度回到舒适区 */
  function makeCompact(msgs, dropped, depth) {
    dropped = dropped || 0;
    return makeLink(msgs, dropped).then(function (r) {
      r.long = r.size > LINK_LIMIT;
      r.compact = true;
      if (r.size <= LINK_LIMIT || msgs.length <= 2 || depth >= 8) return r;
      var per = Math.max(200, r.size / msgs.length);
      var cut = Math.max(1, Math.ceil((r.size - LINK_LIMIT) / per));
      cut = Math.min(cut, msgs.length - 2);
      return makeCompact(msgs.slice(cut), dropped + cut, depth + 1);
    });
  }

  /* ---- 弹层骨架 ---- */
  function buildFrame() {
    ov = document.createElement('div');
    ov.id = 'ds-share-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:#0d0e12;z-index:99998;display:none;justify-content:center;box-sizing:border-box;overflow:hidden';

    sheetEl = document.createElement('div');
    sheetEl.style.cssText = 'width:100%;max-width:520px;height:100%;background:#0f1014;display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box';
    ov.appendChild(sheetEl);

    HEAD = document.createElement('div');
    HEAD.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%;flex:none;padding:calc(10px + env(safe-area-inset-top)) 15px 8px;box-sizing:border-box';

    backBtn = document.createElement('button');
    backBtn.textContent = '‹ 返回';
    backBtn.style.cssText = 'background:none;border:none;color:#8f93a8;font-size:13px;cursor:pointer;padding:2px 4px 2px 0;display:none;flex:none;white-space:nowrap';
    backBtn.onclick = function () { showPicker(); };

    selAllDot = mk('span', 'width:21px;height:21px;border-radius:50%;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;color:#fff;font-size:12px;line-height:1;flex:none;border:1.5px solid #4d6bfe;background:#4d6bfe;transition:background .15s,border-color .15s');
    selAllBtn = document.createElement('button');
    selAllBtn.style.cssText = 'display:none;align-items:center;gap:9px;background:none;border:none;padding:2px 0;cursor:pointer;flex:none';
    selAllBtn.appendChild(selAllDot);
    var selAllLab = mk('span', 'font-size:15px;color:#e9ecf6', '全选');
    selAllBtn.appendChild(selAllLab);

    titleEl = document.createElement('div');
    titleEl.style.cssText = 'color:#eef0f6;font-size:15px;font-weight:600;flex:1;text-align:center;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';

    var close = document.createElement('button');
    close.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>';
    close.style.cssText = 'width:31px;height:31px;border-radius:50%;border:1px solid #34363f;background:none;color:#cfd3de;display:flex;align-items:center;justify-content:center;cursor:pointer;flex:none;padding:0';
    close.onclick = hide;
    HEAD.appendChild(backBtn); HEAD.appendChild(selAllBtn); HEAD.appendChild(titleEl); HEAD.appendChild(close);
    sheetEl.appendChild(HEAD);

    BODY = document.createElement('div');
    BODY.style.cssText = 'width:100%;flex:1 1 auto;min-height:0;overflow:auto;box-sizing:border-box';
    sheetEl.appendChild(BODY);

    FOOT = document.createElement('div');
    FOOT.style.cssText = 'width:100%;flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 15px calc(14px + env(safe-area-inset-bottom));box-sizing:border-box';
    sheetEl.appendChild(FOOT);

    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) hide(); });
  }

  function footReset() {
    FOOT.style.cssText = 'width:100%;flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 15px calc(14px + env(safe-area-inset-bottom));box-sizing:border-box';
  }

  function setFoot(items) {
    footReset();
    FOOT.innerHTML = '';
    items.forEach(function (it) {
      if (it.text) {
        var t = document.createElement('button');
        t.textContent = it.label;
        t.style.cssText = 'background:none;border:none;color:#8b8f9f;font-size:12px;cursor:pointer;padding:4px';
        t.onclick = it.fn;
        FOOT.appendChild(t);
        return;
      }
      var b = document.createElement('button');
      b.textContent = it.label;
      b.style.cssText = 'padding:13px 0;border-radius:12px;font-size:14px;font-weight:600;border:1px solid ' +
        (it.primary ? '#4d6bfe' : '#33343c') + ';background:' + (it.primary ? '#4d6bfe' : '#1d1e24') +
        ';color:' + (it.primary ? '#fff' : '#c9c9d2') + ';cursor:pointer;width:100%';
      b.onclick = it.fn;
      FOOT.appendChild(b);
    });
  }

  function footBusy(text) {
    FOOT.innerHTML = '<div style="text-align:center;color:#8b8f9f;font-size:13px;padding:14px 0">' + text + '</div>';
  }

  function setStage(name, title, showBack) {
    curStage = name;
    var pick = name === 'picker';
    titleEl.textContent = pick ? '' : (title || '');
    backBtn.style.display = showBack ? 'inline-block' : 'none';
    selAllBtn.style.display = pick ? 'inline-flex' : 'none';
    BODY.style.cssText = pick
      ? 'width:100%;flex:1 1 auto;min-height:0;overflow:auto;box-sizing:border-box;padding:0 8px 10px;-webkit-overflow-scrolling:touch'
      : 'width:100%;flex:1 1 auto;min-height:0;overflow:auto;box-sizing:border-box;padding:12px 15px 10px;-webkit-overflow-scrolling:touch';
    BODY.innerHTML = '';
    ov.style.display = 'flex';
  }

  function picked() {
    return allMsgs.filter(function (m, i) { return sel[i]; });
  }

  function syncText() {
    currentText = picked().map(function (m) {
      return (m.role === 'user' ? '我：' : 'AI：') + m.content;
    }).join('\n\n');
  }

/* ---- 第 1 步：选消息（对齐 DeepSeek App：全选 + 勾选列表 + 四个圆形按钮） ---- */
  var IC_IMAGE = '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.5" width="18" height="15" rx="3.2"/><circle cx="8.3" cy="9.5" r="1.4" fill="#fff" stroke="none"/><path d="m4.2 16.4 4.5-4.5 3.6 3.6 2.5-2.5 4.9 4.9"/></svg>';
  var IC_LINK = '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 13.7a4.2 4.2 0 0 0 5.9 0l2.6-2.6a4.2 4.2 0 0 0-5.9-5.9L11.5 6.6"/><path d="M13.7 10.3a4.2 4.2 0 0 0-5.9 0l-2.6 2.6a4.2 4.2 0 0 0 5.9 5.9L12.5 13"/></svg>';
  var IC_WECHAT = '<svg viewBox="0 0 24 24" width="23" height="23" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M10.1 4.2c-3.6 0-6.5 2.3-6.5 5.2 0 1.6.9 3.1 2.3 4.1l-.6 2.2 2.5-1.1c.6.1 1.2.2 1.9.2"/><path d="M14.6 9.4c-3 0-5.5 2-5.5 4.5s2.5 4.5 5.5 4.5c.6 0 1.2-.1 1.8-.2l2.3 1.1-.5-2c1.3-.8 2.1-2 2.1-3.4 0-2.5-2.4-4.5-5.4-4.5z"/><circle cx="7.5" cy="7.7" r=".85" fill="#fff" stroke="none"/><circle cx="12.2" cy="7.7" r=".85" fill="#fff" stroke="none"/><circle cx="12.4" cy="13.6" r=".8" fill="#fff" stroke="none"/><circle cx="16.7" cy="13.6" r=".8" fill="#fff" stroke="none"/></svg>';
  var IC_MORE = '<svg viewBox="0 0 24 24" width="23" height="23" fill="none"><circle cx="5.6" cy="12" r="1.8" fill="#43509e"/><circle cx="12" cy="12" r="1.8" fill="#43509e"/><circle cx="18.4" cy="12" r="1.8" fill="#43509e"/></svg>';

  function shareAction(bg, svg, label, fn) {
    var b = mk('button', 'flex:1 1 0;min-width:0;background:none;border:none;padding:2px 0;display:flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer;font-family:inherit');
    var ic = mk('span', 'width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;flex:none;background:' + bg);
    ic.innerHTML = svg;
    var lb = mk('span', 'font-size:9.5px;color:#bdc1d0;line-height:1.2;white-space:nowrap');
    lb.textContent = label;
    b.appendChild(ic); b.appendChild(lb);
    b.onclick = fn;
    return b;
  }

  function pickerFoot() {
    FOOT.style.cssText = 'width:100%;flex:none;background:#15161b;border-radius:18px 18px 0 0;padding:8px 4px calc(9px + env(safe-area-inset-bottom));box-sizing:border-box;box-shadow:0 -12px 32px rgba(0,0,0,.42)';
    FOOT.innerHTML = '';
    footTitle = mk('div', 'text-align:center;color:#e9ebf4;font-size:13px;font-weight:600;margin:2px 0 6px');
    var row = mk('div', 'display:flex;align-items:flex-start;gap:8px;width:100%;max-width:300px;margin:0 auto');
    row.appendChild(shareAction('#4a89f7', IC_IMAGE, '生成图片', function () { generateImage(); }));
    row.appendChild(shareAction('#575cf6', IC_LINK, '复制链接', copyLinkFlow));
    row.appendChild(shareAction('#22bf5b', IC_WECHAT, '分享到微信', wechatFlow));
    row.appendChild(shareAction('#adb8ee', IC_MORE, '更多分享', moreFlow));
    FOOT.appendChild(footTitle);
    FOOT.appendChild(row);
  }

  function showPicker(focusText, loading) {
    setStage('picker', '', false);
    footTitle = null;

    var rows = mk('div', 'display:flex;flex-direction:column;gap:2px');
    BODY.appendChild(rows);
    if (loading) {
      var ph = mk('div', 'padding:44px 10px;text-align:center;font-size:13.5px;color:#8b90a2');
      ph.id = 'ds-share-loading';
      ph.textContent = '正在读取完整对话…';
      rows.appendChild(ph);
    }
    var rowEls = [];   // 稀疏数组，索引 = 消息序号（只渲染到屏幕附近的那些）
    var cache = [];
    var CHUNK = 18;
    var rendered = 0;

    function preview(m, i) {
      if (cache[i] != null) return cache[i];
      var t = String(m.content || '')
        .replace(/```[\s\S]*?```/g, ' [代码] ')
        .replace(/\*\*|__/g, '')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/`/g, '')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      if (t.length > 170) t = t.slice(0, 170).replace(/\s+$/, '') + '…';
      cache[i] = t || '（空）';
      return cache[i];
    }

    function buildRow(i) {
      var m = allMsgs[i];
      var user = m.role === 'user';
      var r = mk('div', 'display:flex;gap:10px;align-items:flex-start;padding:7px 10px;border-radius:14px;cursor:pointer;transition:background .15s');
      var dot = mk('span', 'width:21px;height:21px;border-radius:50%;box-sizing:border-box;flex:none;margin-top:8px;display:inline-flex;align-items:center;justify-content:center;color:#fff;font-size:12px;line-height:1;border:1.5px solid #4a4c58;background:transparent;transition:background .15s,border-color .15s');
      var wrap = mk('div', 'flex:1;min-width:0;display:flex');
      var tx = mk('div', 'box-sizing:border-box;padding:10px 14px;border-radius:16px;font-size:14.5px;line-height:1.62;white-space:pre-wrap;overflow:hidden;word-break:break-word;' +
        (user
          ? 'align-self:flex-end;margin-left:auto;max-width:min(85%,26rem);background:rgba(77,107,254,.13);border:1px solid #2a2f4a;border-bottom-right-radius:5px;color:#fff'
          : 'align-self:flex-start;max-width:85%;background:#171920;border:1px solid #23252f;border-bottom-left-radius:5px;color:#cdd1de'));
      tx.textContent = preview(m, i);
      wrap.appendChild(tx);
      r.appendChild(dot); r.appendChild(wrap);
      r.onclick = function () { sel[i] = !sel[i]; apply(); };
      if (focusText && m.role !== 'user') {
        var a = String(focusText).replace(/\s+/g, ''), b = String(m.content || '').replace(/\s+/g, '');
        if (a && b && (b.indexOf(a) === 0 || a.indexOf(b) === 0)) r.style.boxShadow = 'inset 0 0 0 1px rgba(77,107,254,.45)';
      }
      rowEls[i] = { el: r, dot: dot };
      return r;
    }

    var sentinel = mk('div', 'height:1px');
    var io = window.IntersectionObserver ? new IntersectionObserver(function (ents) {
      for (var k = 0; k < ents.length; k++) if (ents[k].isIntersecting) { pump(); return; }
    }, { root: BODY, rootMargin: '600px 0px' }) : null;

    function pump() {
      if (rendered >= allMsgs.length) { if (io) io.disconnect(); return; }
      var frag = document.createDocumentFragment();
      var end = Math.min(rendered + CHUNK, allMsgs.length);
      for (var i = rendered; i < end; i++) frag.appendChild(buildRow(i));
      rows.insertBefore(frag, sentinel);
      rendered = end;
      apply();
      if (rendered >= allMsgs.length) {
        if (io) io.disconnect();
        if (sentinel.parentNode) sentinel.remove();
      } else if (!io) {
        setTimeout(pump, 16);
      }
    }

    function apply() {
      var n = 0, all = sel.length > 0;
      for (var i = 0; i < sel.length; i++) { if (sel[i]) n++; else all = false; }
      selAllDot.textContent = all ? '✓' : '';
      selAllDot.style.background = all ? '#4d6bfe' : 'transparent';
      selAllDot.style.borderColor = all ? '#4d6bfe' : '#4a4c58';
      if (footTitle) footTitle.textContent = n ? '已选 ' + n + ' / ' + sel.length + ' 条' : '还没选消息';
      for (var j = 0; j < rowEls.length; j++) {
        var o = rowEls[j];
        if (!o) continue;
        var on = !!sel[j];
        o.el.style.background = on ? 'rgba(77,107,254,.09)' : 'transparent';
        o.dot.textContent = on ? '✓' : '';
        o.dot.style.background = on ? '#4d6bfe' : 'transparent';
        o.dot.style.borderColor = on ? '#4d6bfe' : '#4a4c58';
      }
    }

    selAllBtn.onclick = function () {
      var all = sel.length > 0;
      for (var i = 0; i < sel.length; i++) if (!sel[i]) all = false;
      for (var j = 0; j < sel.length; j++) sel[j] = !all;
      apply();
    };

    rows.appendChild(sentinel);
    syncText();
    pickerFoot();
    pump();
    if (io && sentinel.parentNode && rendered < allMsgs.length) io.observe(sentinel);
  }

/* ---- 第 2 步 A：链接 / 微信 / 更多分享 ---- */
  function withLink(fn) {
    var msgs = picked();
    if (!msgs.length) { toast('先选至少一条消息'); return; }
    if (busy) return;
    busy = true;
    var slow = setTimeout(function () { toast('正在生成链接…'); }, 220);
    makeFitted(msgs, 0, 0).then(function (r) {
      clearTimeout(slow);
      busy = false;
      shareUrl = r.url;
      syncText();
      fn(r);
    }, function () {
      clearTimeout(slow);
      busy = false;
      toast('生成失败，换个浏览器试试');
    });
  }

  function copyLinkFlow() {
    withLink(function (r) {
      copyAttempt(r.url).then(function (ok) {
        if (ok) toast(r.long ? '链接已复制（较长，个别 App 可能截断）' : '链接已复制，粘贴给好友即可');
        else showLinkStage(r);
      });
    });
  }

  /* 结果页上的「精简 / 恢复全部」 */
  function relayLink(compact) {
    var msgs = picked();
    if (!msgs.length) { toast('先选至少一条消息'); return; }
    if (busy) return;
    busy = true;
    toast(compact ? '正在精简…' : '正在恢复全部…');
    var p = compact ? makeCompact(msgs, 0, 0) : makeFitted(msgs, 0, 0);
    p.then(function (r) {
      busy = false;
      shareUrl = r.url;
      syncText();
      showLinkStage(r);
    }, function () { busy = false; toast('生成失败，换个浏览器试试'); });
  }

  function wechatFlow() {
    withLink(function (r) {
      copyAttempt(r.url).then(function (ok) {
        if (ok) toast('链接已复制，去微信粘贴发送');
        else showLinkStage(r);
      });
    });
  }

  function moreFlow() {
    withLink(function (r) {
      if (navigator.share) {
        navigator.share({ title: 'DS Chat 对话', url: r.url }).catch(function () {});
      } else {
        copyAttempt(r.url).then(function (ok) {
          toast(ok ? '链接已复制' : '链接：' + r.url);
        });
      }
    });
  }

  function showLinkStage(r) {
    setStage('link', '分享链接', true);
    syncText();
    var box = mk('div', 'background:#181a20;border:1px solid #262932;border-radius:12px;padding:10px 12px;display:flex;align-items:center;gap:8px');
    var inp = document.createElement('input');
    inp.type = 'text';
    inp.readOnly = true;
    inp.value = r.url;
    inp.style.cssText = 'flex:1;min-width:0;background:none;border:none;color:#dfe3ee;font-size:12.5px;outline:none;padding:2px 0';
    inp.onfocus = function () { inp.select(); };
    var cp = document.createElement('button');
    cp.textContent = '复制';
    cp.style.cssText = 'flex:none;background:#4d6bfe;border:none;color:#fff;font-size:12.5px;padding:6px 13px;border-radius:8px;cursor:pointer;font-family:inherit';
    cp.onclick = function () {
      copyAttempt(r.url).then(function (ok) { toast(ok ? '链接已复制' : '长按输入框手动复制'); });
    };
    box.appendChild(inp); box.appendChild(cp);
    BODY.appendChild(box);
    if (r.long) {
      var warn = mk('div', 'display:flex;align-items:center;gap:10px;background:rgba(217,130,90,.1);border:1px solid rgba(217,130,90,.28);border-radius:12px;padding:11px 12px;margin:10px 0 0');
      var wt = mk('div', 'flex:1;min-width:0;font-size:12px;line-height:1.6;color:#e2a37c',
        r.compact ? ('已精简为最近 ' + r.msgs.length + ' 条，省略最早 ' + (r.omitted || 0) + ' 条。')
                  : ('链接含全部 ' + r.msgs.length + ' 条消息，' + r.url.length + ' 字符。个别 App 会截断超长链接。'));
      var wb = document.createElement('button');
      wb.textContent = r.compact ? '恢复全部' : '精简';
      wb.style.cssText = 'flex:none;background:none;border:1px solid rgba(217,130,90,.5);color:#e2a37c;font-size:12px;padding:6px 12px;border-radius:9px;cursor:pointer;font-family:inherit';
      wb.onclick = function () { relayLink(!r.compact); };
      warn.appendChild(wt); warn.appendChild(wb);
      BODY.appendChild(warn);
    }
    var note = mk('div', 'color:#7e8296;font-size:12px;line-height:1.7;padding:12px 2px 8px');
    note.innerHTML = '链接自带对话内容，<b style="color:#a7abbb;font-weight:600">不会上传服务器</b>。<br>' + (r.omitted ? '较早的 ' + r.omitted + ' 条消息已省略（共加载 ' + r.msgs.length + ' 条）。' : '共 ' + r.msgs.length + ' 条消息。') + (r.gz ? '' : '<br><span style="color:#d9825a">当前浏览器不支持压缩，链接较长。</span>');
    BODY.appendChild(note);

    var meta = mk('div', 'color:#6b6f80;font-size:11.5px;padding:0 2px 10px', '链接长度 ' + r.url.length + ' 字符');
    BODY.appendChild(meta);

    var pv = mk('div', 'width:100%;display:flex;flex-direction:column;gap:8px;padding:2px 0 14px');
    r.msgs.forEach(function (m) {
      var row = mk('div', 'border-radius:10px;padding:9px 11px;font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-word;background:' + (m.role === 'user' ? 'rgba(77,107,254,.13)' : '#171920') + ';color:' + (m.role === 'user' ? '#dfe4f6' : '#c3c7d4') + ';align-self:' + (m.role === 'user' ? 'flex-end' : 'stretch') + ';max-width:' + (m.role === 'user' ? '88%' : '100%'));
      row.textContent = m.content;
      pv.appendChild(row);
    });
    BODY.appendChild(pv);

    function doShareUrl(u) {
      if (!u) return;
      if (navigator.share) navigator.share({ title: 'DS Chat 对话', url: u }).catch(function () {});
      else copyAttempt(u).then(function (ok) { toast(ok ? '链接已复制' : '请长按链接复制'); });
    }

    setFoot([
      { label: '复制链接', primary: true, fn: function () {
          copyAttempt(r.url).then(function (ok) { toast(ok ? '链接已复制' : '长按输入框手动复制'); });
        } },
      { label: '系统分享', fn: function () { doShareUrl(r.url); } }
    ]);
  }

  /* ---- 第 2 步 B：图片 ---- */
  var PAGE_BODY = 5200;   // 每页正文最大高度（px），超出的消息自动排到下一页

  function paginate(msgs) {
    var L = layout(msgs, { budget: 1e9 });
    var pages = [], start = 0, acc = 0;
    for (var i = 0; i < L.blocks.length; i++) {
      var b = L.blocks[i];
      var bh = b.h + GAP + (b.topGap || 0);
      if (i > start && acc + bh > PAGE_BODY) { pages.push(msgs.slice(start, i)); start = i; acc = 0; }
      acc += bh;
    }
    if (start < msgs.length) pages.push(msgs.slice(start));
    return pages.length ? pages : [msgs];
  }

  function generateImage() {
    var msgs = picked();
    if (!msgs.length) { toast('先选至少一条消息'); return; }
    setStage('image', '分享图片', true);
    var wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:12px';
    var tip = document.createElement('div');
    tip.style.cssText = 'color:#8b8f9f;font-size:13px;padding:30px;text-align:center';
    tip.textContent = '生成中…';
    wrap.appendChild(tip);
    BODY.appendChild(wrap);
    setFoot([
      { label: '分享', primary: true, fn: doShareFile },
      { label: '保存图片', fn: doSave },
      { label: '长按图片可存相册', text: true, fn: function () { toast('长按图片 → 存储到照片'); } }
    ]);
    blobs = [];
    var pages;
    try { pages = paginate(msgs); } catch (e) { toast('生成失败：' + e.message); return showPicker(); }
    var total = pages.length;

    function next(k) {
      if (k >= total) {
        if (tip.parentNode) tip.remove();
        if (total > 1) {
          var note = document.createElement('div');
          note.style.cssText = 'color:#8b8f9f;font-size:12px;line-height:1.6;text-align:center;padding:0 4px 4px';
          note.textContent = '共 ' + total + ' 页，分享时会一起发出';
          wrap.insertBefore(note, wrap.firstChild);
        }
        taSelectText(msgs);
        return;
      }
      var pageMsgs = pages[k];
      var cv = render(pageMsgs, { model: modelName(), host: location.host + location.pathname.replace(/[^/]*$/, ''), page: [k + 1, total] });
      toBlob(cv).then(function (b) {
        blobs[k] = b;
        if (total > 1) {
          var lbl = document.createElement('div');
          lbl.style.cssText = 'font-size:11.5px;color:#7d8296;text-align:center;padding:2px 0';
          lbl.textContent = '第 ' + (k + 1) + ' / ' + total + ' 页 · ' + pageMsgs.length + ' 条';
          wrap.appendChild(lbl);
        }
        var img = document.createElement('img');
        img.src = URL.createObjectURL(b);
        img.style.cssText = 'display:block;width:100%;height:auto;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.5);background:#15161a';
        wrap.appendChild(img);
        setTimeout(function () { next(k + 1); }, 12);
      });
    }
    next(0);
  }

  function taSelectText(msgs) {
    currentText = msgs.map(function (m) {
      return (m.role === 'user' ? '我：' : 'AI：') + m.content;
    }).join('\n\n');
  }

  function doSave() {
    var list = (blobs && blobs.length) ? blobs : (blob ? [blob] : []);
    if (!list.length) { toast('图片还没生成好'); return; }
    list.forEach(function (b, i) {
      var a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = 'ds-chat-' + Date.now() + (list.length > 1 ? '-' + (i + 1) : '') + '.png';
      a.click();
    });
    toast(list.length > 1 ? '已保存 ' + list.length + ' 张' : '已保存');
  }

  function doShareFile() {
    var list = (blobs && blobs.length) ? blobs : (blob ? [blob] : []);
    if (!list.length) { toast('图片还没生成好'); return; }
    var ts = Date.now();
    var files = list.map(function (b, i) {
      return new File([b], 'ds-chat-' + ts + (list.length > 1 ? '-' + (i + 1) : '') + '.png', { type: 'image/png' });
    });
    if (navigator.canShare && navigator.canShare({ files: files })) {
      navigator.share({ files: files, title: '对话分享' }).catch(function () {});
    } else {
      doSave();
    }
  }

  function copyAttempt(s) {
    return new Promise(function (res) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(s).then(function () { res(true); },
                                              function () { res(execCopy(s)); });
      } else res(execCopy(s));
    });
  }

  function execCopy(s) {
    var ta = document.createElement('textarea');
    ta.value = s;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    return ok;
  }

  function copyText(s, okMsg) {
    if (!s) return;
    copyAttempt(s).then(function (ok) { toast(ok ? okMsg : '复制失败，长按选中后复制'); });
  }

  function legacyCopy(s, okMsg) {
    var ok = execCopy(s);
    toast(ok ? okMsg : '复制失败，长按选中后复制');
  }

  function hide() {
    if (ov) ov.style.display = 'none';
    if (curStage === 'link') currentText = '';
  }

  function open(opts) {
    var focusText = (typeof opts === 'string' ? opts : (opts && opts.text)) || '';
    if (!ov) buildFrame();
    var dead = document.getElementById('ds-share-overlay');
    if (dead && dead !== ov) { dead.remove(); ov = null; buildFrame(); }
    ov.style.display = 'flex';
    // 先用请求历史里的消息把面板撑起来（几乎瞬开），再异步补全整段对话
    allMsgs = normalize();
    sel = allMsgs.map(function () { return true; });
    showPicker(focusText, !allMsgs.length);
    if (allMsgs.length) {
      collectAll().then(function (list) {
        if (!list || !list.length) { setReady(); return; }
        if (list.length === allMsgs.length && list[list.length - 1].content === allMsgs[allMsgs.length - 1].content) { setReady(); return; }
        if (curStage !== 'picker') return;   // 用户已经选完/切走了，别把人拉回来
        allMsgs = list;
        sel = allMsgs.map(function () { return true; });
        showPicker(focusText);
      });
    } else {
      collectAll().then(function (list) {
        if (!list || !list.length) { toast('还没有对话内容可分享'); hide(); return; }
        if (curStage !== 'picker') return;
        allMsgs = list;
        sel = allMsgs.map(function () { return true; });
        showPicker(focusText);
      });
    }
  }

  function setReady() {
    var r = document.getElementById('ds-share-loading');
    if (r) r.remove();
  }

  /* ---------------- 6. 入口按钮 ---------------- */var SHARE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>';

  /* 找到回答下方的操作行（复制 / 朗读 / 重新生成 那一排） */
  function findActionRow(node) {
    var el = node.parentElement;
    var msg = node.closest('[class*="message-"]') || node.parentElement;
    for (var d = 0; d < 4 && el; d++) {
      var cands = el.querySelectorAll('[class*="actions"]');
      for (var i = 0; i < cands.length; i++) {
        var c = cands[i];
        if (!c.querySelector('button') || c.contains(node)) continue;
        if (!msg.contains(c)) continue;                       // 必须属于同一条消息
        if (!(node.compareDocumentPosition(c) & 4)) continue;  // 必须在正文之后（Node.DOCUMENT_POSITION_FOLLOWING）
        return c;
      }
      el = el.parentElement;
    }
    return null;
  }

  function makeShareButton(srcBtn, label, onClick) {
    var b = srcBtn.cloneNode(false);
    b.setAttribute('data-ds-share', '1');
    b.setAttribute('aria-label', label);
    b.title = label;
    b.innerHTML = SHARE_ICON;
    b.addEventListener('click', function (ev) {
      ev.preventDefault(); ev.stopPropagation();
      onClick();
    });
    return b;
  }

  /* 每条回答加一个分享图标（放在复制 / 重新生成 旁边） */
  function injectRowButtons() {
    var nodes = document.querySelectorAll('.ds-assistant-message-main-content');
    for (var i = 0; i < nodes.length; i++) {
      (function (node) {
        if (node.querySelector('[data-ds-share]')) return;
        var row = findActionRow(node);
        if (!row || row.querySelector('[data-ds-share]')) return;
        var trigger = null, src = null;
        for (var k = 0; k < row.children.length; k++) {
          var ch = row.children[k];
          var bb = ch.querySelector ? ch.querySelector('button') : null;
          if (bb) { trigger = ch; src = bb; break; }
        }
        if (!src) return;
        var sb = makeShareButton(src, '分享对话', function () {
          var t = (node.innerText || node.textContent || '').trim();
          if (!t) { toast('这条还没内容'); return; }
          open({ text: t });
        });
        if (trigger) {
          var wrap = trigger.cloneNode(false);
          wrap.appendChild(sb);
          row.appendChild(wrap);
        } else {
          row.appendChild(sb);
        }
      })(nodes[i]);
    }
  }

  /* 顶栏加一个「分享对话」图标（新对话旁边） */
  function injectHeaderButton() {
    var anchor = document.querySelector('button[aria-label="开启新对话"]');
    if (!anchor || !anchor.parentElement) return;
    var box = anchor.parentElement;
    if (box.querySelector('[data-ds-share-all]')) return;
    var nb = makeShareButton(anchor, '分享对话', function () { open(); });
    nb.setAttribute('data-ds-share-all', '1');
    box.insertBefore(nb, anchor.nextSibling);
  }

  var pending = 0;
  function scheduleInject() {
    if (pending) return;
    pending = setTimeout(function () {
      pending = 0;
      try { injectRowButtons(); injectHeaderButton(); } catch (e) {}
    }, 260);
  }

  function mountUI() {
    try { injectRowButtons(); injectHeaderButton(); } catch (e) {}
  }

  function startWatch() {
    if (!document.body || window.__dsShareObserver) return false;
    window.__dsShareObserver = new MutationObserver(function (muts) {
      for (var i = 0; i < muts.length; i++) {
        if (muts[i].addedNodes && muts[i].addedNodes.length) { scheduleInject(); return; }
        var t = muts[i].target;
        if (t && t.closest && t.closest('.ds-assistant-message-main-content')) { scheduleInject(); return; }
      }
    });
    window.__dsShareObserver.observe(document.body, { childList: true, subtree: true });
    setInterval(function () { scheduleInject(); }, 1500);
    setInterval(function () { try { injectHeaderButton(); } catch (e) {} }, 900);
    return true;
  }

  if (!startWatch()) {
    document.addEventListener('DOMContentLoaded', startWatch);
    window.addEventListener('load', startWatch);
    var tries = 0, tick = setInterval(function () {
      if (startWatch() || ++tries > 40) clearInterval(tick);
    }, 250);
  }
  document.addEventListener('DOMContentLoaded', mountUI);
  window.addEventListener('load', mountUI);
  mountUI();

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountUI);
  else mountUI();
  setTimeout(mountUI, 800);
  setTimeout(mountUI, 2000);

  window.dsShare = {
    open: open, _log: LOG, _normalize: normalize, _pool: pickOne,
    _inject: injectRowButtons, _head: injectHeaderButton,
    _render: render, _layout: layout, _link: makeFitted,
    version: '6'
  };
})();