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

  /* ---------------- 5. UI ---------------- */
  function toast(msg) {
    var t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText = 'position:fixed;left:50%;bottom:96px;transform:translateX(-50%);background:rgba(30,31,38,.96);color:#fff;padding:9px 14px;border-radius:10px;font-size:13px;z-index:99999;box-shadow:0 6px 24px rgba(0,0,0,.4)';
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 1800);
  }

  var ov, cvWrap, blob = null, currentText = '';

  function buildOverlay() {
    ov = document.createElement('div');
    ov.id = 'ds-share-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(5,6,9,.95);backdrop-filter:blur(6px);z-index:99998;display:none;flex-direction:column;align-items:center;padding:16px 14px 22px;box-sizing:border-box;overflow:auto';
    var head = document.createElement('div');
    head.style.cssText = 'color:#e8e8ef;font-size:15px;font-weight:600;margin:6px 0 10px;display:flex;width:100%;max-width:420px;align-items:center;justify-content:space-between';
    head.innerHTML = '<span data-title>分享对话</span>';
    var close = document.createElement('button');
    close.textContent = '✕';
    close.style.cssText = 'background:none;border:none;color:#9a9aa6;font-size:18px;cursor:pointer;padding:4px 8px';
    close.onclick = hide;
    head.appendChild(close);
    ov.appendChild(head);

    cvWrap = document.createElement('div');
    cvWrap.style.cssText = 'width:100%;max-width:420px;border-radius:14px;max-height:52vh;overflow:auto;flex:none;box-shadow:0 10px 40px rgba(0,0,0,.5);background:#15161a';
    ov.appendChild(cvWrap);

    var tip = document.createElement('div');
    tip.textContent = '长按图片可直接保存到相册';
    tip.style.cssText = 'color:#7d7d88;font-size:11px;margin:8px 0 12px;flex:none'
    ov.appendChild(tip);

    var bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;width:100%;max-width:420px;flex:none'
    var mk = function (label, primary, fn) {
      var b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'flex:1;padding:12px 0;border-radius:12px;font-size:14px;font-weight:600;border:1px solid ' + (primary ? '#4d6bfe' : '#33343c') + ';background:' + (primary ? '#4d6bfe' : '#1d1e24') + ';color:' + (primary ? '#fff' : '#c9c9d2') + ';cursor:pointer';
      b.onclick = fn;
      return b;
    };
    bar.appendChild(mk('分享', true, doShare));
    bar.appendChild(mk('保存', false, doSave));
    bar.appendChild(mk('复制文字', false, doCopy));
    ov.appendChild(bar);
    document.body.appendChild(ov);
    ov.addEventListener('click', function (e) { if (e.target === ov) hide(); });
  }

  function hide() { if (ov) ov.style.display = 'none'; }

  function open(opts) {
    var only = typeof opts === 'string' ? opts : (opts && opts.text) || '';
    var msgs = normalize();
    if (only) {
      var pair = pickOne(msgs, only);
      msgs = pair || [{ role: 'assistant', content: only }];
    }
    if (!msgs.length) { toast('还没有对话内容可分享'); return; }
    var dead = document.getElementById('ds-share-overlay');
    if (dead && dead !== ov) dead.remove();
    if (!ov) buildOverlay();
    ov.style.display = 'flex';
    var hd = ov.querySelector('[data-title]');
    if (hd) hd.textContent = only ? '分享回答' : '分享对话';
    cvWrap.innerHTML = '<div style="color:#7d7d88;font-size:13px;padding:28px;text-align:center">生成中…</div>';
    currentText = msgs.map(function (m) { return (m.role === 'user' ? '我：' : 'AI：') + m.content; }).join('\n\n');
    var cv = render(msgs, { model: modelName(), host: location.host + location.pathname.replace(/index\.html$/, '') });
    toBlob(cv).then(function (b) {
      blob = b;
      var url = URL.createObjectURL(b);
      cvWrap.innerHTML = '';
      var img = document.createElement('img');
      img.src = url;
      img.style.cssText = 'display:block;width:100%;height:auto';
      cvWrap.appendChild(img);
    });
  }

  function doSave() {
    if (!blob) { toast('图片还没生成好'); return; }
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ds-chat-' + Date.now() + '.png';
    a.click();
    toast('已保存');
  }

  function doCopy() {
    if (!currentText) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(currentText).then(function () { toast('文字已复制'); }, function () { toast('复制失败'); });
    } else toast('复制不支持');
  }

  function doShare() {
    if (!blob) { toast('图片还没生成好'); return; }
    var file = new File([blob], 'ds-chat.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file], title: '对话分享' }).catch(function () {});
    } else {
      doSave();
    }
  }

var SHARE_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>';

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
        var sb = makeShareButton(src, '分享回答', function () {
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

  window.dsShare = { open: open, _log: LOG, _normalize: normalize, _pool: pickOne, _inject: injectRowButtons, _head: injectHeaderButton, _render: render, _layout: layout, version: VERSION };
})();