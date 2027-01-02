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
    ctx.fillText((opts.model || 'DeepSeek') + ' · ' + L.blocks.length + ' 条消息', PAD + 36, 44);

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
  var ov, HEAD, BODY, FOOT, titleEl, backBtn, curStage = 'picker';
  var allMsgs = [], sel = [], blob = null, shareUrl = '', currentText = '';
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
      return { url: shareDir() + 'share.html#s=' + body, size: body.length, msgs: msgs, omitted: omitted || 0 };
    });
  }

  /* 太长就丢最早的消息，保证链接能被大多数聊天软件完整传递 */
  function makeFitted(msgs, omitted, depth) {
    return makeLink(msgs, omitted).then(function (r) {
      if (r.size <= LINK_LIMIT || msgs.length <= 2 || depth >= 8) return r;
      var per = Math.max(200, r.size / msgs.length);
      var cut = Math.max(1, Math.ceil((r.size - LINK_LIMIT) / per));
      cut = Math.min(cut, msgs.length - 2);
      return makeFitted(msgs.slice(cut), omitted + cut, depth + 1);
    });
  }

  /* ---- 弹层骨架 ---- */
  function buildFrame() {
    ov = document.createElement('div');
    ov.id = 'ds-share-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.62);z-index:99998;display:none;align-items:flex-end;justify-content:center;box-sizing:border-box';

    var sheet = document.createElement('div');
    sheet.style.cssText = 'width:100%;max-width:460px;max-height:88vh;background:#111216;border-radius:18px 18px 0 0;display:flex;flex-direction:column;overflow:hidden;padding:14px 14px 0;box-sizing:border-box;box-shadow:0 -16px 44px rgba(0,0,0,.55)';
    ov.appendChild(sheet);

    HEAD = document.createElement('div');
    HEAD.style.cssText = 'display:flex;align-items:center;gap:6px;width:100%;flex:none;min-height:32px';
    backBtn = document.createElement('button');
    backBtn.textContent = '‹ 返回';
    backBtn.style.cssText = 'background:none;border:none;color:#8f93a8;font-size:13px;cursor:pointer;padding:2px 4px 2px 0;display:none;flex:none;white-space:nowrap';
    backBtn.onclick = function () { showPicker(); };
    titleEl = document.createElement('div');
    titleEl.style.cssText = 'color:#eef0f6;font-size:15px;font-weight:600;flex:1;text-align:center;padding-right:0';
    var close = document.createElement('button');
    close.textContent = '✕';
    close.style.cssText = 'background:none;border:none;color:#9a9aa6;font-size:17px;cursor:pointer;padding:4px 2px;flex:none';
    close.onclick = hide;
    HEAD.appendChild(backBtn); HEAD.appendChild(titleEl); HEAD.appendChild(close);
    sheet.appendChild(HEAD);

    BODY = document.createElement('div');
    BODY.style.cssText = 'width:100%;flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;padding-top:10px;-webkit-overflow-scrolling:touch';
    sheet.appendChild(BODY);

    FOOT = document.createElement('div');
    FOOT.style.cssText = 'width:100%;flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 0 calc(14px + env(safe-area-inset-bottom))';
    sheet.appendChild(FOOT);

    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) hide(); });
  }

  function setFoot(items) {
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
    titleEl.textContent = title;
    backBtn.style.display = showBack ? 'inline-block' : 'none';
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

  /* ---- 第 1 步：选消息 ---- */
  function showPicker(focusText) {
    setStage('picker', '分享对话', false);
    var list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:8px;padding-bottom:4px';

    var bar = document.createElement('div');
    bar.style.cssText = 'display:flex;align-items:center;gap:8px;padding:2px 2px 8px;border-bottom:1px solid #24252d';
    var box = document.createElement('button');
    box.style.cssText = 'display:flex;align-items:center;gap:8px;background:none;border:none;color:#dfe1ea;font-size:13px;cursor:pointer;padding:4px 0';
    var cnt = document.createElement('span');
    cnt.style.cssText = 'color:#8b8f9f;font-size:12px;margin-left:auto';
    bar.appendChild(box); bar.appendChild(cnt);

    function paint() {
      var n = 0;
      for (var i = 0; i < sel.length; i++) if (sel[i]) n++;
      box.innerHTML = '';
      var sq = document.createElement('span');
      var all = n === sel.length;
      var some = n > 0 && !all;
      sq.style.cssText = 'width:17px;height:17px;border-radius:5px;border:1.5px solid ' +
        (n ? '#4d6bfe' : '#4a4b57') + ';background:' + (n ? '#4d6bfe' : 'transparent') +
        ';display:inline-flex;align-items:center;justify-content:center;color:#fff;font-size:11px;line-height:1;flex:none';
      sq.textContent = all ? '✓' : (some ? '–' : '');
      var lab = document.createElement('span');
      lab.textContent = '全选';
      box.appendChild(sq); box.appendChild(lab);
      cnt.textContent = '已选 ' + n + ' / ' + sel.length + ' 条';
      renderRows();
    }

    function allSelected() {
      for (var i = 0; i < sel.length; i++) if (!sel[i]) return false;
      return true;
    }
    box.onclick = function () {
      var all = allSelected();
      for (var i = 0; i < sel.length; i++) sel[i] = !all;
      paint();
    };

    var rows = document.createElement('div');
    rows.style.cssText = 'display:flex;flex-direction:column;gap:8px';
    list.appendChild(bar); list.appendChild(rows);
    BODY.appendChild(list);

    function renderRows() {
      rows.innerHTML = '';
      allMsgs.forEach(function (m, i) {
        var isUser = m.role === 'user';
        var r = document.createElement('div');
        r.style.cssText = 'display:flex;gap:9px;padding:9px 10px;border-radius:11px;border:1px solid ' +
          (sel[i] ? '#3c4a86' : '#25262e') + ';background:' + (sel[i] ? 'rgba(77,107,254,.10)' : '#17181d') +
          ';cursor:pointer;align-items:flex-start';
        var sq = document.createElement('span');
        sq.style.cssText = 'width:17px;height:17px;border-radius:5px;border:1.5px solid ' +
          (sel[i] ? '#4d6bfe' : '#4a4b57') + ';background:' + (sel[i] ? '#4d6bfe' : 'transparent') +
          ';color:#fff;font-size:11px;display:inline-flex;align-items:center;justify-content:center;flex:none;margin-top:1px;line-height:1';
        sq.textContent = sel[i] ? '✓' : '';
        var body = document.createElement('div');
        body.style.cssText = 'min-width:0;flex:1';
        var tag = document.createElement('div');
        tag.textContent = isUser ? '我' : 'AI';
        tag.style.cssText = 'font-size:10px;font-weight:700;letter-spacing:.04em;color:' + (isUser ? '#7fa0ff' : '#8f93a8') + ';margin-bottom:3px';
        var tx = document.createElement('div');
        tx.textContent = (m.content || '').replace(/```[\s\S]*?```/g, ' [代码] ').replace(/[*`#>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 90) || '（空）';
        tx.style.cssText = 'font-size:13px;color:#cfd2dd;line-height:1.45;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical';
        body.appendChild(tag); body.appendChild(tx);
        r.appendChild(sq); r.appendChild(body);
        r.onclick = function () { sel[i] = !sel[i]; paint(); };
        r.setAttribute('data-i', i);
        rows.appendChild(r);
        if (focusText && !isUser) {
          var a = String(focusText).replace(/\s+/g, '');
          var b = String(m.content || '').replace(/\s+/g, '');
          if (b && (b.indexOf(a) === 0 || a.indexOf(b) === 0)) {
            r.style.outline = '1px solid rgba(77,107,254,.45)';
          }
        }
      });
    }

    paint();
    syncText();
    setFoot([
      { label: '生成分享链接', primary: true, fn: generateLink },
      { label: '存为图片', fn: generateImage },
      { label: '复制纯文字', text: true, fn: function () { syncText(); copyText(currentText, '文字已复制'); } }
    ]);
  }

  /* ---- 第 2 步 A：链接 ---- */
  function previewBox(msgs) {
    var wrap = mk('div', 'width:100%;max-width:420px;margin-top:14px;padding-top:10px;border-top:1px solid #22232a');
    wrap.appendChild(mk('div', 'font-size:10.5px;letter-spacing:.1em;color:#63677a;margin-bottom:8px', '内容预览'));
    var shown = msgs.length > 8 ? msgs.slice(0, 8) : msgs;
    shown.forEach(function (m) {
      var isU = m.role === 'user';
      var line = mk('div', 'display:flex;justify-content:' + (isU ? 'flex-end' : 'flex-start') + ';margin-bottom:6px');
      var b = mk('div', 'max-width:88%;padding:6px 9px;border-radius:9px;font-size:12px;line-height:1.5;color:' + (isU ? '#fff' : '#ccd0dc') + ';background:' + (isU ? '#3d55cc' : '#1b1c22') + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis');
      var txt = m.content.replace(/\*\*/g, '').replace(/`{1,3}/g, '').replace(/\s+/g, ' ').trim();
      if (txt.length > 68) txt = txt.slice(0, 68) + '…';
      b.textContent = txt;
      line.appendChild(b);
      wrap.appendChild(line);
    });
    if (msgs.length > 8) wrap.appendChild(mk('div', 'font-size:11px;color:#63677a;text-align:center;margin:2px 0 4px', '… 还有 ' + (msgs.length - 8) + ' 条'));
    return wrap;
  }

  function generateLink() {
    var msgs = picked();
    if (!msgs.length) { toast('先选至少一条消息'); return; }
    setStage('link', '分享链接', true);
    footBusy('正在生成链接…');
    BODY.innerHTML = '<div style="color:#8b8f9f;font-size:13px;padding:30px;text-align:center">正在压缩对话…</div>';
    makeFitted(msgs, 0, 0).then(function (r) {
      shareUrl = r.url;
      setStage('link', '分享链接', true);
      var box = document.createElement('div');
      box.style.cssText = 'width:100%;max-width:420px;background:#14151a;border:1px solid #2a2b34;border-radius:12px;padding:0 12px;height:46px;display:flex;align-items:center;box-sizing:border-box';
      var ta = document.createElement('input');
      ta.type = 'text';
      ta.value = r.url;
      ta.readOnly = true;
      ta.style.cssText = 'flex:1;min-width:0;background:none;border:none;outline:none;color:#dfe2ee;font-size:13px;font-family:ui-monospace,Menlo,monospace;text-overflow:ellipsis;padding:0';
      ta.addEventListener('focus', function () { try { ta.select(); } catch (e) {} });
      box.appendChild(ta);

      var note = document.createElement('div');
      note.textContent = '拿到链接的人都能打开看到这段对话 · 内容存在链接里，不会上传服务器';
      note.style.cssText = 'color:#7c8093;font-size:11px;line-height:1.5;margin:9px 2px 0';

      var meta = document.createElement('div');
      var kb = Math.max(1, Math.round(r.size / 1024 * 10) / 10);
      meta.textContent = r.msgs.length + ' 条消息 · 链接 ' + kb + ' KB' +
        (r.omitted ? ' · 已省略较早的 ' + r.omitted + ' 条' : '');
      meta.style.cssText = 'color:#7c8093;font-size:11px;margin:6px 2px 0';

      BODY.appendChild(box); BODY.appendChild(note); BODY.appendChild(meta);
      BODY.appendChild(previewBox(r.msgs));
      syncText();
      setFoot([
        { label: '复制链接', primary: true, fn: function () { copyText(shareUrl, '链接已复制'); } },
        { label: '分享…', fn: doShareUrl }
      ]);
    }, function () {
      toast('生成失败，换个浏览器试试');
      showPicker();
    });
  }

  function doShareUrl() {
    if (!shareUrl) return;
    if (navigator.share) {
      navigator.share({ title: 'DS Chat 对话', url: shareUrl }).catch(function () {});
    } else {
      copyText(shareUrl, '链接已复制');
    }
  }

  /* ---- 第 2 步 B：图片 ---- */
  function generateImage() {
    var msgs = picked();
    if (!msgs.length) { toast('先选至少一条消息'); return; }
    setStage('image', '分享图片', true);
    BODY.innerHTML = '<div style="color:#8b8f9f;font-size:13px;padding:30px;text-align:center">生成中…</div>';
    setFoot([
      { label: '分享', primary: true, fn: doShareFile },
      { label: '保存图片', fn: doSave },
      { label: '长按图片可存相册', text: true, fn: function () { toast('长按图片 → 存储到照片'); } }
    ]);
    try {
      var cv = render(msgs, { model: modelName(), host: location.host + location.pathname.replace(/[^/]*$/, '') });
      toBlob(cv).then(function (b) {
        blob = b;
        var img = document.createElement('img');
        img.src = URL.createObjectURL(b);
        img.style.cssText = 'display:block;width:100%;height:auto;border-radius:14px;box-shadow:0 10px 40px rgba(0,0,0,.5);background:#15161a';
        BODY.innerHTML = '';
        BODY.appendChild(img);
        taSelectText(msgs);
      });
    } catch (e) { toast('生成失败：' + e.message); showPicker(); }
  }

  function taSelectText(msgs) {
    currentText = msgs.map(function (m) {
      return (m.role === 'user' ? '我：' : 'AI：') + m.content;
    }).join('\n\n');
  }

  function doSave() {
    if (!blob) { toast('图片还没生成好'); return; }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ds-chat-' + Date.now() + '.png';
    a.click();
    toast('已保存');
  }

  function doShareFile() {
    if (!blob) { toast('图片还没生成好'); return; }
    var file = new File([blob], 'ds-chat.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: '对话分享' }).catch(function () {});
    } else {
      doSave();
    }
  }

  function copyText(s, okMsg) {
    if (!s) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(s).then(function () { toast(okMsg); },
                                           function () { legacyCopy(s, okMsg); });
    } else legacyCopy(s, okMsg);
  }

  function legacyCopy(s, okMsg) {
    var ta = document.createElement('textarea');
    ta.value = s;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) {}
    ta.remove();
    toast(ok ? okMsg : '复制失败，长按选中后复制');
  }

  function hide() {
    if (ov) ov.style.display = 'none';
    if (curStage === 'link') currentText = '';
  }

  function open(opts) {
    var focusText = (typeof opts === 'string' ? opts : (opts && opts.text)) || '';
    allMsgs = normalize();
    if (!allMsgs.length) { toast('还没有对话内容可分享'); return; }
    sel = allMsgs.map(function () { return true; });
    if (!ov) buildFrame();
    var dead = document.getElementById('ds-share-overlay');
    if (dead && dead !== ov) { dead.remove(); ov = null; buildFrame(); }
    ov.style.display = 'flex';
    showPicker(focusText);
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
    version: '5'
  };
})();