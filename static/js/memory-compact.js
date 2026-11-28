/* memory-compact.js v1 — 对话记忆滚动摘要
 * 原理：demo 发请求前会把历史截断（原逻辑只留最近 12 轮 / 6 万字符），旧消息直接丢弃 → 聊久了失忆。
 * 本模块接管选段：超预算的旧对话先由 deepseek-flash 异步压缩成 ≤180 字摘要存 localStorage，
 * 之后每次请求在消息最前面插入一条「【前文记忆】…」，实现全对话覆盖。
 * 由 main.js（打补丁后）调用 window.__dsMem.build / .drain。
 */
(function () {
  var BUDGET = 60000;      // 与原版一致的近期消息字符预算
  var SUMMARY_MAX = 180;   // 摘要目标字数
  var queued = null;       // 待注入的消息（build 时放入，drain 时取走）
  var flying = false;      // 摘要请求是否进行中（去重）

  function textOf(m) {
    if (!m) return '';
    var c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map(function (p) {
        if (!p) return '';
        if (typeof p === 'string') return p;
        return p.text || p.thinking || '';
      }).join('\n');
    }
    return String(c || '');
  }

  function hash(s) {
    var h = 0;
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  function pairSize(p, es, eo) {
    try { return JSON.stringify([es(p[0]), eo(p[1])]).length; } catch (e) { return 9999; }
  }

  function keyOf(pairs) {
    var head = textOf(pairs[0] && pairs[0][0]).slice(0, 200);
    return 'chat-demo:memsum:' + hash(head);
  }

  function load(k) {
    try {
      var v = JSON.parse(localStorage.getItem(k) || 'null');
      return v && typeof v.text === 'string' && typeof v.count === 'number' ? v : null;
    } catch (e) { return null; }
  }

  function save(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {}
  }

  function summarize(key, apiKey, oldText, transcript, foldCount) {
    if (flying) return;
    flying = true;
    var prompt = '你是对话记忆压缩器。'
      + '把下列内容（可能含一段"此前摘要"和若干轮旧对话）合并压缩成一段不超过'
      + SUMMARY_MAX + '字的中文摘要，只保留：关键事实、用户明确说过的决定与偏好、进行中的任务与约定。'
      + '不要标题、不要对话、不要客套话，直接输出摘要正文。\n\n'
      + (oldText ? '【此前摘要】\n' + oldText + '\n\n' : '')
      + '【旧对话】\n' + transcript;
    fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: 'deepseek-flash',
        stream: false,
        max_tokens: 500,
        messages: [{ role: 'user', content: prompt }]
      })
    }).then(function (r) { return r.json(); }).then(function (d) {
      var t = ((((d || {}).choices || [])[0] || {}).message || {}).content || '';
      t = t.trim();
      if (t) save(key, { count: foldCount, text: t });
      flying = false;
    }).catch(function () { flying = false; });
  }

  /* 入口：pairs = 全部 [user, assistant] 对（来自 eu(history)）。
   * 返回要发送的近期 pairs（含预算回退），并把摘要消息排入注入队列。 */
  function build(pairs, es, eo, apiKey) {
    queued = null;
    // 从最新往前装，直到 6 万字符预算用完
    var recent = [], c = 0;
    for (var i = pairs.length - 1; i >= 0; i--) {
      var z = pairSize(pairs[i], es, eo);
      if (recent.length && c + z > BUDGET) break;
      recent.unshift(pairs[i]);
      c += z;
    }
    var overflow = pairs.length - recent.length;
    if (overflow <= 0) return recent;

    var key = keyOf(pairs);
    var st = load(key);
    if (st && st.count >= overflow) {
      // 摘要已覆盖全部溢出部分 → 注入
      queued = [{ role: 'user', content: '【前文记忆】' + st.text }];
      return recent;
    }
    // 摘要缺失或不够新 → 后台补做（下一次请求即可用上）
    if (!flying && apiKey) {
      var from = st ? st.count : 0;
      var parts = [];
      for (var j = from; j < overflow; j++) {
        parts.push('用户：' + textOf(pairs[j][0]));
        parts.push('助手：' + textOf(pairs[j][1]));
      }
      summarize(key, apiKey, st ? st.text : '', parts.join('\n'), overflow);
    }
    return recent;
  }

  function drain() {
    var q = queued || [];
    queued = null;
    return q;
  }

  window.__dsMem = { build: build, drain: drain };
})();
