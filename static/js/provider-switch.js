/* provider-switch v1 — 多 API / 多模型接入层（在 model-switch2 与 roles 之间加载）
 *
 * 架构：fetch 包裹链 roles(最外) → provider-switch → model-switch2 → native。
 *  - roles：在最外层把角色 system 提示词注入 body（原始 URL 仍是 api.deepseek.com，对所有 provider 生效）。
 *  - 本层：读当前 provider。
 *      deepseek（内置）：原样透传，URL/鉴权/模型交由内层 model-switch2 处理。
 *      openai 兼容（用户添加）：改写 URL 到 provider 的 completions 端点，
 *          设置 Authorization=Bearer <key>，把 body 清洗成标准 OpenAI 字段，model 写当前选中。
 *  - model-switch2：仅在 URL 仍是 api.deepseek.com（即 deepseek provider）时改模型/剥离字段；
 *      被本层改写后不再命中，避免重复处理。
 *
 * 存储：
 *   chat-demo:providers        用户添加的 provider 数组 [{id,name,base,key,models:[]}], 无 deepseek
 *   chat-demo:active-provider  'deepseek' 或 用户 provider 的 id
 *   chat-demo:model           当前模型（与 model-switch2 共享同一 key，pill 显示同步）
 *   chat-demo:prov-model:<id> 每个 provider 记忆自己的模型
 *
 * 暴露 window.__dsProvider = { active, providers, add, remove, setActive, setModel, get }
 */
(function () {
  'use strict';
  if (window.__dsProvider) return;

  var KEY_PROVIDERS = 'chat-demo:providers';
  var KEY_ACTIVE = 'chat-demo:active-provider';
  var KEY_MODEL = 'chat-demo:model';

  var BUILTIN = { id: 'deepseek', name: 'DeepSeek', builtin: true, type: 'deepseek', base: '', key: '', models: [] };

  var DEMO = { id: 'demo-local', name: '本地 Mock', type: 'openai', base: 'http://127.0.0.1:8766/v1', key: 'sk-mock', models: ['mock-model'], demo: true };
  function isLocalHost() {
    try { return /^(127\.0\.0\.1|localhost)$/.test(location.hostname); } catch (e) { return false; }
  }
  function loadProviders() {
    var arr;
    try {
      var p = JSON.parse(localStorage.getItem(KEY_PROVIDERS) || '[]');
      arr = Array.isArray(p) ? p.filter(function (x) { return x && x.id && !x.demo; }) : [];
    } catch (e) { arr = []; }
    if (isLocalHost() && !arr.some(function (x) { return x.id === 'demo-local'; })) arr.push(DEMO);
    return arr;
  }
  function saveProviders(arr) {
    try {
      localStorage.setItem(KEY_PROVIDERS, JSON.stringify((arr || []).filter(function (x) { return !x.demo; })));
    } catch (e) {}
  }
  function curModel() {
    return localStorage.getItem(KEY_MODEL) || 'deepseek-flash';
  }
  function activeId() {
    return localStorage.getItem(KEY_ACTIVE) || 'deepseek';
  }
  function activeProvider() {
    if (activeId() === 'deepseek') {
      var b = BUILTIN;
      b.key = localStorage.getItem('chat-demo:api-key') || '';
      b.models = ['deepseek-flash', 'deepseek-v4-pro'];
      return b;
    }
    var ps = loadProviders();
    for (var i = 0; i < ps.length; i++) if (ps[i].id === activeId()) return ps[i];
    // 回退内置
    var f = BUILTIN; f.key = localStorage.getItem('chat-demo:api-key') || ''; f.models = ['deepseek-flash'];
    return f;
  }
  function providerModel(pid) {
    if (pid === 'deepseek') return curModel();
    return localStorage.getItem(KEY_MODEL + ':' + pid) || '';
  }
  function currentModelOfActive() {
    var p = activeProvider();
    if (p.id === 'deepseek') return curModel();
    var m = providerModel(p.id) || curModel();
    return m;
  }

  /* ---------- URL / body 归一化 ---------- */
  var KEY_SYS = 'chat-demo:sysprompt';
  var SYS_DEFAULT = '该助手为DeepSeek，由深度求索公司创造。';
  function loadSys() {
    try {
      var o = JSON.parse(localStorage.getItem(KEY_SYS) || 'null');
      if (o && typeof o.text === 'string') return { mode: o.mode === 'append' ? 'append' : (o.mode === 'replace' ? 'replace' : 'none'), text: o.text };
    } catch (e) {}
    return { mode: 'none', text: '' };
  }
  function saveSys(o) { localStorage.setItem(KEY_SYS, JSON.stringify({ mode: o.mode, text: o.text })); }
  function applySysPrompt(body) {
    var cfg = loadSys();
    if (cfg.mode === 'none' || !cfg.text) return false;
    var cur = typeof body.system === 'string' ? body.system : '';
    body.system = cfg.mode === 'append'
      ? (cur ? cur + '\n\n' + cfg.text : cfg.text)
      : cfg.text;
    return true;
  }
  function normCompletions(base) {
    base = (base || '').trim().replace(/\/+$/, '');
    if (!base) return null;
    if (/\/chat\/completions$/.test(base)) return base;
    return base + '/chat/completions';
  }
  function contentToText(c) {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map(function (b) {
        if (!b) return '';
        if (b.type === 'text') return b.text || '';
        if (b.type === 'image' || b.type === 'image_url') return '[图片]';
        if (b.type === 'document') return '[文档]';
        return '';
      }).join('');
    }
    if (c == null) return '';
    try { return JSON.stringify(c); } catch (e) { return ''; }
  }
  /* main.js 走 Anthropic 协议（/anthropic/v1/messages），这里转成 OpenAI 请求体 */
  function buildOpenAIBody(body, model) {
    var out = { model: model, stream: true, messages: [] };
    if (body.max_tokens != null) out.max_tokens = body.max_tokens;
    if (body.temperature != null) out.temperature = body.temperature;
    if (body.top_p != null) out.top_p = body.top_p;
    if (body.stop) out.stop = body.stop;
    var seen = {};
    function push(role, content) {
      if (!content) return;
      var k = role + '|' + content;
      if (seen[k]) return;
      seen[k] = 1;
      out.messages.push({ role: role, content: content });
    }
    if (typeof body.system === 'string' && body.system) out.messages.push({ role: 'system', content: body.system });
    if (Array.isArray(body.messages)) {
      body.messages.forEach(function (m) {
        if (!m) return;
        var role = m.role;
        if (role === 'latest_reminder' || role === 'reminder' || role === 'system') role = 'system';
        else if (role === 'assistant') role = 'assistant';
        else role = 'user';
        push(role, contentToText(m.content));
      });
    }
    if (!out.messages.length) out.messages.push({ role: 'user', content: '' });
    return out;
  }
  function cloneHeaders(h) {
    if (h instanceof Headers) { var o = {}; h.forEach(function (v, k) { o[k] = v; }); return o; }
    if (h && typeof h === 'object') {
      var c = {};
      Object.keys(h).forEach(function (k) { c[k] = h[k]; });
      return c;
    }
    return {};
  }
  function hasHeader(h, name) {
    if (!h) return false;
    if (h instanceof Headers) return h.has(name);
    var low = name.toLowerCase();
    return Object.keys(h).some(function (k) { return k.toLowerCase() === low; });
  }
  function setAuth(init, key) {
    if (!key) return;
    if (init.headers instanceof Headers) { init.headers.set('Authorization', 'Bearer ' + key); return; }
    // cloneHeaders 已保证是普通对象
    var low = null;
    Object.keys(init.headers).forEach(function (k) { if (k.toLowerCase() === 'authorization') low = k; });
    if (low) init.headers[low] = 'Bearer ' + key;
    else init.headers['Authorization'] = 'Bearer ' + key;
  }

  function sseEvent(name, obj) {
    return 'event: ' + name + '\ndata: ' + JSON.stringify(obj) + '\n\n';
  }
  function msgStart(model) {
    return { type: 'message_start', message: { id: 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8), type: 'message', role: 'assistant', model: model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } };
  }
  /* 把 OpenAI 兼容响应（流式/非流式）翻译成 main.js 能解析的 Anthropic SSE */
  function anthropicFromOpenAI(resp, model) {
    var ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.indexOf('text/event-stream') < 0) {
      return resp.text().then(function (t) {
        var text = '';
        try {
          var j = JSON.parse(t);
          if (j.error) text = '[API 错误] ' + (j.error.message || JSON.stringify(j.error));
          else if (j.choices && j.choices[0] && j.choices[0].message) text = j.choices[0].message.content || '';
        } catch (e) { text = t; }
        var f = sseEvent('message_start', msgStart(model))
          + sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
          + sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text } })
          + sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 })
          + sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } })
          + sseEvent('message_stop', { type: 'message_stop' });
        return new Response(f, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      });
    }
    var reader = resp.body.getReader();
    var dec = new TextDecoder();
    var enc = new TextEncoder();
    var st = { thinkOpen: false, textOpen: false, thinkIdx: 0, textIdx: 0, buf: '', done: false, n: 0 };
    var out = new ReadableStream({
      start: function (ctrl) {
        function send(name, obj) { try { ctrl.enqueue(enc.encode(sseEvent(name, obj))); } catch (e) {} }
        function handle(d) {
          if (!d) return;
          var rc = d.reasoning_content || d.reasoning || '';
          if (!rc && Array.isArray(d.reasoning_details)) {
            rc = d.reasoning_details.map(function (x) { return (x && (x.text || x.summary || x.content)) || ''; }).join('');
          }
          if (!rc && typeof d.thinking === 'string') rc = d.thinking;
          if (rc) {
            if (!st.thinkOpen) { st.thinkOpen = true; st.thinkClosed = false; st.thinkIdx = 0; st.textIdx = 1; send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }); }
            send('content_block_delta', { type: 'content_block_delta', index: st.thinkIdx, delta: { type: 'thinking_delta', thinking: rc } });
          }
          if (d.content) {
            if (!st.textOpen) {
              if (st.thinkOpen && !st.thinkClosed) { st.thinkClosed = true; send('content_block_stop', { type: 'content_block_stop', index: st.thinkIdx }); }
              if (!st.textStarted) { st.textStarted = true; if (!st.thinkOpen) { st.textIdx = 0; } }
              st.textOpen = true; send('content_block_start', { type: 'content_block_start', index: st.textIdx, content_block: { type: 'text', text: '' } });
            }
            send('content_block_delta', { type: 'content_block_delta', index: st.textIdx, delta: { type: 'text_delta', text: d.content } });
          }
        }
        function finish() {
          if (st.done) return;
          st.done = true;
          if (st.thinkOpen && !st.thinkClosed) { st.thinkClosed = true; send('content_block_stop', { type: 'content_block_stop', index: st.thinkIdx }); }
          if (st.textOpen && !st.textClosed) { st.textClosed = true; send('content_block_stop', { type: 'content_block_stop', index: st.textIdx }); }
          send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: st.n } });
          send('message_stop', { type: 'message_stop' });
          try { ctrl.close(); } catch (e) {}
        }
        send('message_start', msgStart(model));
        (function pump() {
          reader.read().then(function (r) {
            if (r.done) { finish(); return; }
            st.buf += dec.decode(r.value, { stream: true });
            if (st.buf.indexOf('[DONE]') >= 0) { finish(); return; }
            var parts = st.buf.split('\n');
            st.buf = parts.pop();
            parts.forEach(function (line) {
              if (line.indexOf('data:') !== 0) return;
              var d = line.slice(5).trim();
              if (!d) return;
              if (d === '[DONE]') { finish(); return; }
              try {
                var j = JSON.parse(d);
                if (j.error) { send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '[API 错误] ' + (j.error.message || JSON.stringify(j.error)) } }); return; }
                if (j.choices && j.choices[0] && j.choices[0].delta) { st.n++; handle(j.choices[0].delta); }
              } catch (e) {}
            });
            pump();
          }).catch(function () { finish(); });
        })();
      }
    });
    return new Response(out, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
  }

  /* ---------- fetch 包裹（位于 roles 之内、model-switch2 之外） ---------- */
  var of = window.fetch;
  try { window.__dsOrigFetch = of; } catch (e0) {}
  window.fetch = function (input, init) {
    var p = activeProvider();
    var isPost2Ds = typeof input === 'string' && input.indexOf('api.deepseek.com') >= 0 &&
      init && (init.method || 'GET').toUpperCase() === 'POST' && typeof init.body === 'string';
    try {
      if (isPost2Ds) {
        var b0 = JSON.parse(init.body);
        if (b0 && Array.isArray(b0.messages) && applySysPrompt(b0)) {
          init = Object.assign({}, init);
          init.body = JSON.stringify(b0);
        }
      }
    } catch (eS) { /* 改不动就按原样发 */ }
    try {
      if (p.type !== 'deepseek' && isPost2Ds) {
        var body = JSON.parse(init.body);
        if (body && Array.isArray(body.messages)) {
          var model = currentModelOfActive();
          var oa = buildOpenAIBody(body, model);
          var url = normCompletions(p.base);
          if (url) {
            init = Object.assign({}, init);
            init.headers = cloneHeaders(init.headers);
            setAuth(init, p.key);
            if (!hasHeader(init.headers, 'Content-Type')) init.headers['Content-Type'] = 'application/json';
            if (!hasHeader(init.headers, 'Accept')) init.headers['Accept'] = 'text/event-stream';
            init.body = JSON.stringify(oa);
            return of(url, init).then(function (r) {
              try { return anthropicFromOpenAI(r, model); } catch (e) { return r; }
            });
          }
        }
      }
    } catch (e) { /* 任何异常都不拦请求，退回原样 */ }
    return of(input, init);
  };

  /* ---------- 界面：provider 胶囊 + 面板（右下角，位于模型胶囊上方） ---------- */
  var pill, panel;
  var inRefresh = false;
  function refreshPill() {
    if (inRefresh) return; inRefresh = true;
    try {
      if (pill) {
        var p = activeProvider();
        var m = currentModelOfActive();
        pill.innerHTML = '<span class="ds-prov-ico">⚡</span><span class="ds-prov-name">' + p.name + '</span><span class="ds-prov-sep">·</span><span class="ds-prov-model">' + (m || '—') + '</span>';
      }
    } finally { inRefresh = false; }
  }
  function mountPill() {
    if (pill || !document.body) return;
    pill = document.createElement('button');
    pill.id = 'ds-provider-pill';
    pill.type = 'button';
    document.body.appendChild(pill);
    pill.addEventListener('click', function (e) { e.stopPropagation(); togglePanel(); });
    refreshPill();
  }

  function openPanel() {
    if (panel) return;
    panel = document.createElement('div');
    panel.id = 'ds-provider-panel';
    document.body.appendChild(panel);
    var p = activeProvider();
    var ps = loadProviders();
    var rows = '<div class="ds-prov-header"><span class="ds-prov-title">API 接入</span><button class="ds-prov-x" type="button">✕</button></div>';
    rows += '<div class="ds-prov-sub">Provider</div>';
    rows += provRow(BUILTIN);
    ps.forEach(function (u) { rows += provRow(u); });
    if (p.type !== 'deepseek' && p.models && p.models.length) {
      rows += '<div class="ds-prov-sub">模型（' + p.name + '）</div>';
      p.models.forEach(function (mm) {
        rows += '<div class="ds-prov-mrow' + (mm === currentModelOfActive() ? ' active' : '') + '" data-model="' + mm + '">' +
          '<span class="ds-prov-mid">' + mm + '</span><span class="ds-prov-mcheck">✓</span></div>';
      });
    }
    rows += '<div class="ds-prov-form">' +
      '<div class="ds-prov-fl"><span>名称</span><input data-f="name" placeholder="Kimi / OpenRouter…"></div>' +
      '<div class="ds-prov-fl"><span>Base URL</span><input data-f="base" placeholder="https://api.moonshot.cn/v1" autocapitalize="off" autocorrect="off"></div>' +
      '<div class="ds-prov-fl"><span>API Key</span><input data-f="key" type="password" placeholder="sk-…" autocapitalize="off" autocorrect="off"></div>' +
      '<div class="ds-prov-fl"><span>模型</span><input data-f="models" placeholder="kimi-k2, moonshot-v1-8k"></div>' +
      '<div class="ds-prov-fl"><button class="ds-prov-auto" type="button">⟳ 从 API 获取模型</button></div>' +
      '<div class="ds-prov-hint">Key 只存在本机，不会上传。</div>' +
      '<div class="ds-prov-fbtns"><button class="ds-prov-save" type="button">保存</button><button class="ds-prov-cancel" type="button">取消</button></div>' +
      '</div>' +
      '<div class="ds-prov-footer"><button class="ds-prov-add" type="button">＋ 添加新 API</button><button class="ds-prov-del" type="button">删除…</button></div>';
    panel.innerHTML = rows;
    panel.addEventListener('click', onClick, true);
    setTimeout(function () { document.addEventListener('click', onOutside, true); }, 0);
    panel.querySelector('.ds-prov-x').addEventListener('click', function (e) { e.stopPropagation(); closePanel(); });
    panel.querySelector('.ds-prov-add').addEventListener('click', function (e) { e.stopPropagation(); addProvider(); });
    panel.querySelector('.ds-prov-del').addEventListener('click', function (e) { e.stopPropagation(); deleteProvider(); });
    var form = panel.querySelector('.ds-prov-form');
    if (form) {
      form.querySelector('.ds-prov-save').addEventListener('click', function (e) { e.stopPropagation(); saveNewProvider(form); });
      form.querySelector('.ds-prov-cancel').addEventListener('click', function (e) { e.stopPropagation(); form.classList.remove('show'); });
      var ab = form.querySelector('.ds-prov-auto');
      if (ab) ab.addEventListener('click', function (e) { e.stopPropagation(); autoModels(form, ab); });
      form.addEventListener('click', function (e) { e.stopPropagation(); });
    }
  }
  function provRow(u) {
    var active = u.id === activeId();
    var sub = u.demo ? '本地测试 · 不花钱' : (u.builtin ? '内置 · 默认' : (hostOf(u.base) || '自定义'));
    return '<div class="ds-prov-row' + (active ? ' active' : '') + '" data-prov="' + u.id + '">' +
      '<span class="ds-prov-emoji">' + (u.demo ? '🧪' : (u.builtin ? '🔵' : '🔌')) + '</span>' +
      '<span class="ds-prov-txt"><span class="ds-prov-nm">' + u.name + '</span><span class="ds-prov-sub2">' + sub + '</span></span>' +
      '<span class="ds-prov-check">✓</span></div>';
  }
  function hostOf(base) {
    try { return new URL(base).host; } catch (e) { return ''; }
  }
  function onClick(e) {
    var pr = e.target.closest('[data-prov]');
    if (pr) {
      var pid = pr.getAttribute('data-prov');
      var old = activeProvider();
      if (old && old.id !== pid) { try { localStorage.setItem(KEY_MODEL + ':' + old.id, curModel()); } catch (e0) {} }
      localStorage.setItem(KEY_ACTIVE, pid);
      var prov = pid === 'deepseek' ? BUILTIN : loadProviders().filter(function (x) { return x.id === pid; })[0];
      if (prov) {
        var m = providerModel(pid) || (prov.models && prov.models[0]) || '';
        if (!m && prov.type === 'deepseek') m = 'deepseek-flash';
        if (m) { localStorage.setItem(KEY_MODEL, m); if (window.__dsModel) try { window.__dsModel.set(m); } catch (err) {} }
      }
      refreshPill();
      closePanel();
      refreshPill();
      return;
    }
    var mr = e.target.closest('[data-model]');
    if (mr) {
      var mm = mr.getAttribute('data-model');
      var ap = activeProvider();
      localStorage.setItem(KEY_MODEL, mm);
      localStorage.setItem(KEY_MODEL + ':' + ap.id, mm);
      if (window.__dsModel) { try { window.__dsModel.set(mm); } catch (err3) {} }
      refreshPill();
      closePanel();
      refreshPill();
      return;
    }
    if (e.target.closest('.ds-prov-add') || e.target.closest('.ds-prov-del')) return; // 已单独绑定
    closePanel();
  }
  function onOutside(e) {
    if (panel && panel.contains && panel.contains(e.target)) return;
    closePanel();
  }
  function closePanel() {
    if (!panel) return;
    panel.remove();
    document.removeEventListener('click', onOutside, true);
    panel = null;
  }
  function togglePanel() { panel ? closePanel() : openPanel(); }

  /* ---------- 增删 provider ---------- */
  function addProvider() {
    var f = panel && panel.querySelector('.ds-prov-form');
    if (!f) return;
    f.classList.add('show');
    var first = f.querySelector('input');
    if (first) setTimeout(function () { try { first.focus(); } catch (e) {} }, 60);
  }
  function saveNewProvider(f) {
    function val(k) { var el = f.querySelector('[data-f="' + k + '"]'); return el ? (el.value || '').trim() : ''; }
    var name = val('name') || '自定义 API';
    var base = val('base');
    var key = val('key');
    var mlist = val('models').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!base) { alert('请填写 API Base（到 /v1 为止）'); return; }
    if (!/^https?:\/\//i.test(base)) { alert('Base 需要以 http:// 或 https:// 开头'); return; }
    if (!key) { alert('请填写 API Key'); return; }
    if (!mlist.length) { alert('请至少填一个模型 ID'); return; }
    var id = 'p' + Date.now();
    var arr = loadProviders();
    arr.push({ id: id, name: name, base: base.replace(/\/+$/, ''), key: key, models: mlist, type: 'openai' });
    saveProviders(arr);
    localStorage.setItem(KEY_ACTIVE, id);
    localStorage.setItem(KEY_MODEL, mlist[0]);
    localStorage.setItem(KEY_MODEL + ':' + id, mlist[0]);
    if (window.__dsModel) { try { window.__dsModel.set(mlist[0]); } catch (e) {} }
    f.classList.remove('show');
    closePanel();
    openPanel();
    refreshPill();
  }
  function deleteProvider() {
    var ps = loadProviders().filter(function (x) { return !x.demo; });
    if (!ps.length) { alert('没有可删除的自定义 API'); return; }
    var list = ps.map(function (x, i) { return (i + 1) + '. ' + x.name; }).join('\n');
    var ans = prompt('要删除哪个 API？输入序号：\n' + list, '');
    if (!ans) return;
    var idx = parseInt(ans, 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= ps.length) return;
    var removed = ps.splice(idx, 1)[0];
    saveProviders(ps);
    if (activeId() === removed.id) localStorage.setItem(KEY_ACTIVE, 'deepseek');
    refreshPill();
    closePanel();
  }

  /* ---------- 样式（对齐 roles 面板质感） ---------- */
  var css = [
    '#ds-provider-pill{position:fixed;right:8px;bottom:calc(env(safe-area-inset-bottom,0px) + 196px);z-index:60;display:inline-flex;align-items:center;gap:5px;max-width:calc(100% - 88px);background:rgba(255,255,255,.07);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:5px 11px;font-size:12px;color:#e6e6ea;cursor:pointer;font-family:inherit;-webkit-tap-highlight-color:transparent;white-space:nowrap;transition:background .15s,border-color .15s}',
    '#ds-provider-pill .ds-prov-ico{font-size:12px}',
    '#ds-provider-pill .ds-prov-name{max-width:80px;overflow:hidden;text-overflow:ellipsis}',
    '#ds-provider-pill .ds-prov-sep{color:rgba(255,255,255,.3)}',
    '#ds-provider-pill .ds-prov-model{max-width:96px;overflow:hidden;text-overflow:ellipsis;color:rgba(255,255,255,.62)}',
    '#ds-provider-pill:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.24)}',
    '#ds-provider-pill .ds-prov-ico{font-size:13px}',
    '#ds-provider-pill .ds-prov-name{font-weight:500}',
    '#ds-provider-pill .ds-prov-sep{color:rgba(255,255,255,.35)}',
    '#ds-provider-pill .ds-prov-model{color:#a9a9b0;max-width:90px;overflow:hidden;text-overflow:ellipsis}',
    '#ds-provider-panel{position:fixed;right:8px;bottom:calc(env(safe-area-inset-bottom,0px) + 216px);max-width:340px;width:calc(100% - 32px);max-width:340px;background:rgba(30,30,36,.86);backdrop-filter:blur(24px) saturate(1.3);-webkit-backdrop-filter:blur(24px) saturate(1.3);border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:10px;z-index:9999;max-height:calc(100vh - 270px);overflow-y:auto;-webkit-overflow-scrolling:touch;box-shadow:0 20px 60px rgba(0,0,0,.55),0 2px 8px rgba(0,0,0,.4);animation:dsProvIn .18s cubic-bezier(.2,.8,.3,1)}',
    '@keyframes dsProvIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}',
    '#ds-provider-panel .ds-prov-header{display:flex;align-items:center;justify-content:space-between;padding:4px 8px 8px}',
    '#ds-provider-panel .ds-prov-title{font-size:13px;color:#8f8f8f;font-weight:500;letter-spacing:.02em}',
    '#ds-provider-panel .ds-prov-x{width:28px;height:28px;display:flex;align-items:center;justify-content:center;border:none;background:rgba(255,255,255,.06);border-radius:9px;color:#8f8f8f;font-size:13px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .12s,color .12s}',
    '#ds-provider-panel .ds-prov-x:hover{background:rgba(255,255,255,.14);color:#fff}',
    '#ds-provider-panel .ds-prov-sub{font-size:11px;color:#6f6f75;font-weight:600;letter-spacing:.06em;text-transform:uppercase;padding:8px 8px 4px}',
    '#ds-provider-panel .ds-prov-row{display:flex;align-items:center;gap:11px;padding:8px 9px;border-radius:12px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .12s;border:1px solid transparent}',
    '#ds-provider-panel .ds-prov-row:hover{background:rgba(255,255,255,.05)}',
    '#ds-provider-panel .ds-prov-row.active{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16)}',
    '#ds-provider-panel .ds-prov-emoji{font-size:17px;width:34px;height:34px;display:flex;align-items:center;justify-content:center;flex-shrink:0;background:rgba(255,255,255,.06);border-radius:9px}',
    '#ds-provider-panel .ds-prov-txt{flex:1;display:flex;flex-direction:column;gap:1px;min-width:0}',
    '#ds-provider-panel .ds-prov-nm{font-size:14px;color:#dcdce0;font-weight:500}',
    '#ds-provider-panel .ds-prov-row.active .ds-prov-nm{color:#fff;font-weight:600}',
    '#ds-provider-panel .ds-prov-sub2{font-size:11.5px;color:#7c7c82;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#ds-provider-panel .ds-prov-check{font-size:13px;color:#4c8bf5;width:14px;text-align:center;opacity:0;flex-shrink:0}',
    '#ds-provider-panel .ds-prov-row.active .ds-prov-check{opacity:1}',
    '#ds-provider-panel .ds-prov-mrow{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:10px;cursor:pointer;border:1px solid transparent;transition:background .12s}',
    '#ds-provider-panel .ds-prov-mrow:hover{background:rgba(255,255,255,.05)}',
    '#ds-provider-panel .ds-prov-mrow.active{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16)}',
    '#ds-provider-panel .ds-prov-mid{flex:1;font-size:13px;color:#c9c9cf;font-family:ui-monospace,monospace}',
    '#ds-provider-panel .ds-prov-mrow.active .ds-prov-mid{color:#fff;font-weight:600}',
    '#ds-provider-panel .ds-prov-mcheck{font-size:12px;color:#4c8bf5;width:14px;text-align:center;opacity:0}',
    '#ds-provider-panel .ds-prov-mrow.active .ds-prov-mcheck{opacity:1}',
    '#ds-provider-panel .ds-prov-footer{display:flex;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid rgba(255,255,255,.08)}',
    '#ds-provider-panel .ds-prov-add,#ds-provider-panel .ds-prov-del{flex:1;padding:9px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#dcdce0;font-size:13px;cursor:pointer;font-family:inherit;-webkit-tap-highlight-color:transparent;transition:background .12s}',
    '#ds-provider-panel .ds-prov-add:hover,#ds-provider-panel .ds-prov-del:hover{background:rgba(255,255,255,.12)}',
    '#ds-provider-panel .ds-prov-del{color:#c98a8a}',
    '#ds-provider-panel .ds-prov-form{display:none;padding:6px 2px 2px}',
    '#ds-provider-panel .ds-prov-form.show{display:block}',
    '#ds-provider-panel .ds-prov-fl{display:flex;align-items:center;gap:8px;margin:6px 0}',
    '#ds-provider-panel .ds-prov-fl span{flex:0 0 64px;font-size:12px;color:#8f8f98}',
    '#ds-provider-panel .ds-prov-fl input{flex:1;min-width:0;padding:8px 10px;border-radius:9px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.04);color:#e6e6ea;font-size:13px;font-family:inherit;outline:none;-webkit-appearance:none}',
    '#ds-provider-panel .ds-prov-fl input:focus{border-color:rgba(120,160,255,.6)}',
    '#ds-provider-panel .ds-prov-hint{font-size:11px;color:#77777f;margin:4px 0 8px 72px}',
    '#ds-provider-panel .ds-prov-fbtns{display:flex;gap:8px;margin-top:4px}',
    '#ds-provider-panel .ds-prov-save,#ds-provider-panel .ds-prov-cancel{flex:1;padding:9px;border-radius:10px;border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);color:#dcdce0;font-size:13px;font-family:inherit;cursor:pointer}',
    '#ds-provider-panel .ds-prov-save{background:rgba(120,160,255,.18);border-color:rgba(120,160,255,.35);color:#cddcff}',
    '.ds-pset{padding:14px 0 4px;border-top:1px solid rgba(128,128,128,.22)}',
    '.ds-pset-h{font-size:14px;font-weight:500;margin-bottom:2px;color:inherit}',
    '.ds-pset-sub{font-size:11px;opacity:.5;margin-bottom:10px;color:inherit}',
    '.ds-pset-row{display:flex;align-items:center;gap:8px;padding:11px 10px;border-radius:10px;background:rgba(128,128,128,.10);margin-bottom:6px;font-size:13px;color:inherit}',
    '.ds-pset-row:active{background:rgba(128,128,128,.2)}',
    '.ds-pset-nm{flex:0 0 auto;color:inherit}',
    '.ds-pset-md{font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;text-align:right;opacity:.55;color:inherit}',
    '.ds-pset-ok{color:#3fae73;font-weight:600}',
    '.ds-pset-test{font-size:11px;opacity:.55;padding:2px 6px;border-radius:6px;border:1px solid rgba(128,128,128,.35);margin-left:4px;flex:0 0 auto}',
    '.ds-pset-edit{font-size:12px;opacity:.55;padding:1px 5px;margin-left:2px;flex:0 0 auto}',
    '.ds-pset-systoggle{cursor:pointer}',
    '.ds-pset-sysmode{font-size:11px;opacity:.55;margin-left:4px}',
    '.ds-pset-sysbox{display:none;margin-top:4px}',
    '.ds-pset-sysbox.show{display:block}',
    '.ds-pset-sysbox textarea{width:100%;box-sizing:border-box;min-height:76px;font:inherit;font-size:13px;padding:8px;border-radius:10px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}',
    '.ds-pset-md.good{color:#3fae73!important;opacity:1;font-size:11px}',
    '.ds-pset-md.err{color:#d9534f!important;opacity:1;font-size:11px}',
    '.ds-pset-del{opacity:.45;padding:0 4px;color:inherit}',
    '.ds-pset-add{display:block;width:100%;margin-top:2px;padding:10px;border-radius:10px;border:1px dashed rgba(128,128,128,.45);background:transparent;color:inherit;opacity:.75;font-size:13px;font-family:inherit}',
    '.ds-pset-form{display:none;margin:8px 0 6px}',
    '.ds-pset-form.show{display:block}',
    '.ds-pset-form label{display:flex;align-items:center;gap:8px;margin:7px 0;font-size:12px;opacity:.6;color:inherit}',
    '.ds-pset-form label input{flex:1;min-width:0;padding:8px 10px;border-radius:9px;border:1px solid rgba(128,128,128,.32);background:rgba(128,128,128,.10);color:inherit;font-size:13px;font-family:inherit;outline:none;-webkit-appearance:none;opacity:1}',
    '.ds-pset-btns{display:flex;gap:8px;margin-top:8px}',
    '.ds-pset-btns button{flex:1;padding:9px;border-radius:9px;border:1px solid rgba(128,128,128,.32);background:rgba(128,128,128,.10);color:inherit;font-size:13px;font-family:inherit}',
    '.ds-pset-save{background:rgba(80,128,255,.85)!important;border-color:transparent!important;color:#fff!important;font-weight:500}',
    '.ds-prov-auto,.ds-pset-auto{display:block;width:100%;padding:8px;border-radius:9px;border:1px dashed rgba(128,128,128,.4);background:transparent;color:inherit;opacity:.75;font-size:12.5px;font-family:inherit}',
    '.ds-prov-auto:disabled,.ds-pset-auto:disabled{opacity:.45}'
  ].join('\n');
  (function addCss() {
    var s = document.createElement('style');
    s.id = 'ds-provider-style';
    s.textContent = css;
    document.head.appendChild(s);
  })();

  /* ---------- 启动 ---------- */
  /* ---------- 切换到某供应商 ---------- */
  function switchTo(pid) {
    var old = activeProvider();
    if (old && old.id !== pid) { try { localStorage.setItem(KEY_MODEL + ':' + old.id, curModel()); } catch (e) {} }
    localStorage.setItem(KEY_ACTIVE, pid);
    var prov = pid === 'deepseek' ? BUILTIN : loadProviders().filter(function (x) { return x.id === pid; })[0];
    if (!prov) return;
    var m = providerModel(pid) || (prov.models && prov.models[0]) || '';
    if (!m && prov.type === 'deepseek') m = 'deepseek-flash';
    if (m) {
      localStorage.setItem(KEY_MODEL, m);
      if (window.__dsModel) { try { window.__dsModel.set(m); } catch (e2) {} }
    }
    refreshPill();
    renderSettings();
  }

/* ---------- 设置面板里的区块 ---------- */
  function findSettingsContent() {
    var c = document.querySelector('.dialogMain-_85c1b .content-_85c1b');
    if (c) return c;
    var els = document.querySelectorAll('div');
    for (var i = 0; i < els.length; i++) {
      var e = els[i];
      if (!e.children.length && (e.textContent || '').indexOf('输入 API Key') === 0) return e.parentElement;
    }
    return null;
  }
  function renderSettings() {
    var el = document.getElementById('ds-prov-settings');
    if (!el) return;
    var ps = [BUILTIN].concat(loadProviders());
    var act = activeProvider();
    var rows = '';
    ps.forEach(function (p) {
      var on = p.id === act.id;
      var md;
      if (on) {
        md = p.id === 'deepseek' ? curModel() : (providerModel(p.id) || curModel());
        if (p.models && p.models.length && md && p.models.indexOf(md) < 0) md = p.models[0];
      } else {
        md = (p.models && p.models[0]) || (p.type === 'deepseek' ? 'deepseek-flash' : '');
      }
      rows += '<div class="ds-pset-row" data-pid="' + p.id + '">' +
        '<span class="ds-pset-nm">' + (p.demo ? '🧪 ' : '') + esc(p.name) + '</span>' +
        '<span class="ds-pset-md" data-out="' + p.id + '">' + esc(md || '') + '</span>' +
        '<span class="ds-pset-test" data-test="' + p.id + '">测试</span>' +
        (!p.builtin && !p.demo ? '<span class="ds-pset-edit" data-edit="' + p.id + '">✎</span>' : '') +
        (on ? '<span class="ds-pset-ok">✓</span>' : '') +
        (!p.builtin && !p.demo ? '<span class="ds-pset-del" data-del="' + p.id + '">✕</span>' : '') +
        '</div>';
    });
    el.innerHTML = '<div class="ds-pset-h">API 供应商</div>' +
      '<div class="ds-pset-sub">切换后下一条消息生效 · Key 只在本机</div>' +
      '<div class="ds-pset-list">' + rows + '</div>' +
      '<div class="ds-pset-form">' +
      '<label>名称<input data-f="name" placeholder="Kimi / OpenRouter"></label>' +
      '<label>Base URL<input data-f="base" placeholder="https://api.moonshot.cn/v1" autocapitalize="off" autocorrect="off"></label>' +
      '<label>API Key<input data-f="key" type="password" placeholder="sk-…" autocapitalize="off" autocorrect="off"></label>' +
      '<label>模型<input data-f="models" placeholder="kimi-k2, moonshot-v1-8k"></label>' +
      '<button class="ds-pset-auto" type="button">⟳ 从 API 获取模型</button>' +
      '<div class="ds-pset-btns"><button class="ds-pset-save" type="button">保存</button><button class="ds-pset-cancel" type="button">取消</button></div>' +
      '</div>' +
      '<button class="ds-pset-add" type="button">＋ 添加新 API</button>' +
      '<div class="ds-pset-h ds-pset-systoggle">系统提示词 <span class="ds-pset-sysmode">' + (loadSys().mode === 'replace' ? '已替换' : loadSys().mode === 'append' ? '已追加' : '默认') + '</span></div>' +
      '<div class="ds-pset-sysbox' + (el._sysOpen ? ' show' : '') + '">' +
      '<div class="ds-pset-sub">内置原文：' + SYS_DEFAULT + '　留「默认」就原样发，不额外加东西。</div>' +
      '<textarea data-sys rows="4" placeholder="写你想要的系统设定，比如：回答简洁，不寒暄。"></textarea>' +
      '<div class="ds-pset-btns"><button class="ds-pset-sysbtn" data-sysmode="replace" type="button">替换内置</button><button class="ds-pset-sysbtn" data-sysmode="append" type="button">追加到内置</button><button class="ds-pset-sysbtn" data-sysmode="reset" type="button">恢复默认</button></div>' +
      '</div>';
    var ta = el.querySelector('[data-sys]');
    if (ta) ta.value = loadSys().text || '';
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function testLabel(s, txt) {
    if (s >= 200 && s < 300) return '✓ 可用';
    if (s === 400) return '✓ 可用（400 参数）';
    if (s === 401 || s === 403) return '✗ ' + s + ' Key 无效';
    if (s === 404) return '✗ 404 路径不对';
    if (s === 429) return '✗ 429 限流/额度';
    return '✗ HTTP ' + s;
  }
  function testProvider(pid, rowEl) {
    var out = rowEl.querySelector('[data-out]');
    var p = pid === 'deepseek' ? BUILTIN : loadProviders().filter(function (x) { return x.id === pid; })[0];
    if (!p) return;
    var key = p.type === 'deepseek' ? (localStorage.getItem('chat-demo:api-key') || '') : p.key;
    var m = p.type === 'deepseek' ? 'deepseek-flash' : ((p.models && p.models[0]) || '');
    if (!key) { if (out) { out.textContent = '✗ 没有 Key'; out.className = 'ds-pset-md err'; } return; }
    if (!m) { if (out) { out.textContent = '✗ 没有模型'; out.className = 'ds-pset-md err'; } return; }
    if (out) { out.textContent = '测试中…'; out.className = 'ds-pset-md'; }
    var url, headers, body;
    if (p.type === 'deepseek') {
      url = 'https://api.deepseek.com/anthropic/v1/messages';
      headers = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
      body = JSON.stringify({ model: m, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
    } else {
      url = p.base.replace(/\/+$/, '') + '/chat/completions';
      headers = { 'content-type': 'application/json', 'authorization': 'Bearer ' + key };
      body = JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false });
    }
    var f = window.__dsOrigFetch || window.fetch;
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var tm = setTimeout(function () { try { ctrl && ctrl.abort(); } catch (e) {} }, 10000);
    f(url, { method: 'POST', headers: headers, body: body, mode: 'cors', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) { return r.text().then(function (t) { clearTimeout(tm); return { s: r.status, t: t }; }); })
      .then(function (res) { if (out) { out.textContent = testLabel(res.s, res.t); out.className = 'ds-pset-md ' + (res.s >= 200 && res.s < 500 && res.s !== 401 && res.s !== 403 ? 'good' : 'err'); } })
      .catch(function () { clearTimeout(tm); if (out) { out.textContent = '✗ 网络不通'; out.className = 'ds-pset-md err'; } });
  }
  function bindSettings(el) {
    el.addEventListener('click', function (e) {
      var t = e.target;
      var f = el.querySelector('.ds-pset-form');
      if (t.closest('.ds-pset-systoggle')) { e.preventDefault(); el._sysOpen = !el._sysOpen; renderSettings(); return; }
      var syb = t.closest('[data-sysmode]');
      if (syb) {
        e.preventDefault();
        var mode = syb.getAttribute('data-sysmode');
        var box = el.querySelector('[data-sys]');
        var txt = box ? box.value.trim() : '';
        if (mode === 'reset') { saveSys({ mode: 'none', text: '' }); renderSettings(); return; }
        if (!txt) { alert('先写点内容'); return; }
        saveSys({ mode: mode, text: txt });
        el._sysOpen = true;
        renderSettings();
        return;
      }
      var del = t.closest ? t.closest('[data-del]') : null;
      if (del) {
        e.preventDefault(); e.stopPropagation();
        var id = del.getAttribute('data-del');
        var p = loadProviders().filter(function (x) { return x.id === id; })[0];
        if (!p) return;
        if (!confirm('删除「' + p.name + '」？')) return;
        var arr = loadProviders().filter(function (x) { return x.id !== id; });
        saveProviders(arr);
        if (activeId() === id) { localStorage.setItem(KEY_ACTIVE, 'deepseek'); localStorage.setItem(KEY_MODEL, 'deepseek-flash'); }
        renderSettings(); refreshPill();
        return;
      }
      var tb = t.closest ? t.closest('[data-test]') : null;
      if (tb) { e.preventDefault(); e.stopPropagation(); testProvider(tb.getAttribute('data-test'), tb.parentElement); return; }
      var ed = t.closest ? t.closest('[data-edit]') : null;
      if (ed) {
        e.preventDefault(); e.stopPropagation();
        var eid = ed.getAttribute('data-edit');
        var ep = loadProviders().filter(function (x) { return x.id === eid; })[0];
        if (!ep) return;
        el._editing = eid;
        f.classList.add('show');
        f.querySelector('[data-f="name"]').value = ep.name || '';
        f.querySelector('[data-f="base"]').value = ep.base || '';
        f.querySelector('[data-f="key"]').value = ep.key || '';
        f.querySelector('[data-f="models"]').value = (ep.models || []).join(', ');
        var sb = f.querySelector('.ds-pset-save'); if (sb) sb.textContent = '更新';
        try { f.scrollIntoView({ block: 'nearest' }); } catch (x) {}
        return;
      }
      var row = t.closest ? t.closest('[data-pid]') : null;
      if (row) { e.preventDefault(); e.stopPropagation(); switchTo(row.getAttribute('data-pid')); return; }
      if (t.closest('.ds-pset-add')) {
        e.preventDefault(); el._editing = null; f.classList.add('show');
        ['name', 'base', 'key', 'models'].forEach(function (k) { var x = f.querySelector('[data-f="' + k + '"]'); if (x) x.value = ''; });
        var sb0 = f.querySelector('.ds-pset-save'); if (sb0) sb0.textContent = '保存';
        var i = f.querySelector('input'); if (i) setTimeout(function () { try { i.focus(); } catch (x) {} }, 60);
        return;
      }
      if (t.closest('.ds-pset-cancel')) { e.preventDefault(); el._editing = null; f.classList.remove('show'); var sb1 = f.querySelector('.ds-pset-save'); if (sb1) sb1.textContent = '保存'; return; }
      if (t.closest('.ds-pset-auto')) {
        e.preventDefault();
        var ab2 = t.closest('.ds-pset-auto');
        autoModels(f, ab2);
        return;
      }
      if (t.closest('.ds-pset-save')) {
        e.preventDefault();
        function val(k) { var x = f.querySelector('[data-f="' + k + '"]'); return x ? (x.value || '').trim() : ''; }
        var name = val('name') || '自定义 API', base = val('base'), key = val('key');
        var mlist = val('models').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (!/^https?:\/\//i.test(base)) { alert('Base 需要以 http:// 或 https:// 开头'); return; }
        if (!key) { alert('请填写 API Key'); return; }
        if (!mlist.length) { alert('请至少填一个模型 ID'); return; }
        var arr = loadProviders();
        var editing = el._editing;
        if (editing && arr.some(function (x) { return x.id === editing; })) {
          arr = arr.map(function (x) {
            if (x.id !== editing) return x;
            return { id: x.id, name: name, base: base.replace(/\/+$/, ''), key: key, models: mlist, type: x.type || 'openai' };
          });
          saveProviders(arr);
          if (activeId() === editing) {
            var cur = curModel();
            if (mlist.indexOf(cur) < 0) {
              localStorage.setItem(KEY_MODEL, mlist[0]);
              try { localStorage.setItem(KEY_MODEL + ':' + editing, mlist[0]); } catch (eM) {}
              if (window.__dsModel) { try { window.__dsModel.set(mlist[0]); } catch (eM2) {} }
            }
          }
          el._editing = null;
          f.classList.remove('show');
          renderSettings();
          try { document.dispatchEvent(new CustomEvent('ds:provider')); } catch (eP) {}
          return;
        }
        var id = 'p' + Date.now();
        arr.push({ id: id, name: name, base: base.replace(/\/+$/, ''), key: key, models: mlist, type: 'openai' });
        saveProviders(arr);
        f.classList.remove('show');
        switchTo(id);
      }
    });
  }
  /* 从 Base URL + Key 直接问 /models，像 nanoMuse 那样自动列出可用模型 */
  function autoModels(box, btn) {
    var g = function (k) { var x = box.querySelector('[data-f="' + k + '"]'); return x ? String(x.value || '').trim() : ''; };
    var base = g('base').replace(/\/+$/, '');
    var key = g('key');
    var mi = box.querySelector('[data-f="models"]');
    if (!base) { btn.textContent = '先填 Base URL'; return; }
    if (!key) { btn.textContent = '先填 API Key'; return; }
    var old = btn.textContent;
    btn.disabled = true; btn.textContent = '获取中…';
    fetch(base + '/models', {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      var arr = (j && (j.data || j.models)) || [];
      var ids = arr.map(function (x) { return typeof x === 'string' ? x : (x && (x.id || x.name)); }).filter(Boolean);
      if (!ids.length) throw new Error('没返回模型');
      var cur = mi ? String(mi.value || '').split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean) : [];
      ids.forEach(function (id) { if (cur.indexOf(id) < 0) cur.push(id); });
      if (mi) mi.value = cur.join(', ');
      btn.textContent = '✓ 已获取 ' + ids.length + ' 个';
    }).catch(function (e) {
      btn.textContent = '✗ ' + (e.message || '获取失败');
    }).then(function () {
      btn.disabled = false;
      setTimeout(function () { btn.textContent = old; }, 2400);
    });
  }

  function normalizeModel() {
    var p = activeProvider();
    if (!p || p.type === 'deepseek' || !p.models || !p.models.length) return;
    var m = curModel();
    if (m && p.models.indexOf(m) >= 0) return;
    localStorage.setItem(KEY_MODEL, p.models[0]);
    if (window.__dsModel) { try { window.__dsModel.set(p.models[0]); } catch (e) {} }
  }
  function mountSettings() {
    var scheduled = false;
    function inject() {
      scheduled = false;
      var content = findSettingsContent();
      if (!content) return;
      var el = document.getElementById('ds-prov-settings');
      if (el && content.contains(el)) { return; }
      el = document.createElement('div');
      el.id = 'ds-prov-settings';
      el.className = 'ds-pset';
      var anchor = content.children[0];
      if (anchor && anchor.nextSibling) content.insertBefore(el, anchor.nextSibling); else content.appendChild(el);
      bindSettings(el);
      renderSettings();
    }
    var obs = new MutationObserver(function () {
      if (scheduled) return;
      scheduled = true;
      setTimeout(inject, 120);
    });
    obs.observe(document.body, { childList: true, subtree: true });
    inject();
  }

  function boot() { normalizeModel(); mountSettings(); try { document.addEventListener('ds:provider', function () { try { normalizeModel(); } catch (e) {} }); } catch (e) {} }
  if (document.body) boot(); else document.addEventListener('DOMContentLoaded', boot);

  window.__dsProvider = {
    active: activeProvider,
    providers: loadProviders,
    add: addProvider,
    remove: deleteProvider,
    setActive: function (pid) {
      localStorage.setItem(KEY_ACTIVE, pid);
      refreshPill();
      /* 通知模型列表：换了供应商，重新问 /models */
      try { document.dispatchEvent(new CustomEvent('ds:provider')); } catch (e) {}
    },
    setModel: function (m) { localStorage.setItem(KEY_MODEL, m); refreshPill(); },
    get: currentModelOfActive
  };
})();
