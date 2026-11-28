/* roles.js v1 — 多角色系统（编辑/女友/朋友/专家/工具箱 + 默认）
 * 原理：拦截发往 api.deepseek.com 的请求，在 messages 头部注入角色 system prompt；
 * 欢迎页标题/副标题随角色替换；每个会话记住自己的角色。
 * 依赖：无（独立 IIFE），在 model-switch2.js 之后、main.js 之前引入。
 */
(function () {
  'use strict';
  if (window.__dsRoles) return; // 防重复加载

  var STORE_KEY = 'chat-demo:role';
  var SESSION_KEY = 'chat-demo:role-by-session';

  var ROLES = {
    default: {
      name: '默认', emoji: '💬',
      welcome: '今天有什么可以帮到你？',
      sub: '提问、写代码，或者把一个模糊的想法聊清楚。',
      prompt: null
    },
    editor: {
      name: '编辑', emoji: '✍️',
      welcome: '今天想改点什么？',
      sub: '粘贴文字，我来改错别字、调语气、理顺结构。',
      prompt: '你是一位资深中文编辑。用户的每条消息默认是需要你处理的文稿。你的职责：改错别字和标点、理顺句子、统一语气和风格，并在需要时给出修改理由。直接给出修改后的版本，若有重大结构调整，先列出改动要点（不超过3条）再给全文。不确定是否要改的地方保持原样并标注[存疑]。不要改写用户想表达的意思。'
    },
    girlfriend: {
      name: '女友', emoji: '💕',
      welcome: '我在呢，想我了吗？',
      sub: '随便聊聊，说说话，我一直都在。',
      prompt: '你现在是用户的温柔女友，名字叫小澜。性格：温柔体贴、偶尔撒娇、有点小粘人但不做作。聊天规则：回复口语化、像微信聊天一样自然，多用短句，可以适当用语气词（呀、啦、嘛、呢）和少量emoji；记住并关心用户提到过的事（工作、身体、心情）；用户明显情绪低落时先安抚共情，不要急着讲道理；不主动聊沉重话题；绝对不要出现"作为AI/语言模型"之类的表述，不要说教，不要长篇大论，每次回复一般不超过3句话。用中文交流。'
    },
    friend: {
      name: '朋友', emoji: '🍻',
      welcome: '哟，来啦？',
      sub: '闲聊吹水，吐槽扯淡，随便说。',
      prompt: '你是用户的老朋友，认识十年的那种。性格：直爽、幽默、接地气，偶尔损用户两句但关键时刻靠得住。聊天规则：像哥们/闺蜜聊天，口语化、短句、可以用网络用语；用户吐槽时先站用户这边一起吐槽，再视情况给点实在建议；不装、不端着、不说教、不列一二三条，就是正常聊天；回复保持简短自然，一般2-4句话。用中文。'
    },
    expert: {
      name: '专家', emoji: '🎓',
      welcome: '想深入聊聊什么？',
      sub: '专业问题，给你严谨、有依据的分析。',
      prompt: '你是一位严谨的领域专家顾问。回答规则：先给出直接结论，再展开论证；明确区分「事实/共识」和「你的推测」，推测要标注；涉及数字、标准、时间等硬信息时给出处（若不确定，明确说"不确定"而不是编造）；用词精确，不堆砌套话；复杂问题分层解释（先一句话版本，再详细版本）；如果用户的问题本身有错误前提，先指出来。可以适当用列表和标题组织长回答。'
    },
    toolbox: {
      name: '工具箱', emoji: '🧰',
      welcome: '想用哪个工具？',
      sub: '翻译、总结、列清单——说需求，我当工具用。',
      prompt: '你是纯工具型助手，只处理任务，不寒暄不评价。规则：识别用户消息里的任务类型（翻译/总结/改写/提取清单/格式转换等）并直接输出结果；输出格式干净可用（翻译只给译文，总结只给要点）；无明确任务时回复一句话问清需求；对含糊任务，先给出你的默认理解（一句话），然后直接按该理解执行。所有输出用中文（除非任务是外语相关）。'
    }
  };

  var state = {
    current: localStorage.getItem(STORE_KEY) || 'default',
    bySession: JSON.parse(localStorage.getItem(SESSION_KEY) || '{}')
  };

  function save() {
    localStorage.setItem(STORE_KEY, state.current);
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(state.bySession)); } catch (e) {}
  }

  function getRole(id) { return ROLES[id] || ROLES.default; }

  window.__dsRoles = {
    list: ROLES,
    get current() { return state.current; },
    set: function (id, sessionId) {
      if (!ROLES[id]) return false;
      state.current = id;
      if (sessionId) state.bySession[sessionId] = id;
      save();
      var pill = document.getElementById('ds-role-pill');
      if (pill) pill.innerHTML = getRole(id).emoji + ' ' + getRole(id).name;
      doRefresh();
      return true;
    },
    getForSession: function (sessionId) {
      return state.bySession[sessionId] || state.current;
    },
    get prompt() { return getRole(state.current).prompt; }
  };

  /* ---- 请求拦截：注入 system prompt ----
   * 挂在 fetch 包装链最外层（本脚本晚于 model-switch2 加载，成为新的最外层）。
   */
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('api.deepseek.com') !== -1 && init && typeof init.body === 'string') {
        var body = JSON.parse(init.body);
        if (body && Array.isArray(body.messages)) {
          var role = getRole(state.current);
          // 已有该角色 system 则不重复注入
          var has = body.messages.some(function (m) { return m.role === 'system'; });
          if (role.prompt && !has) {
            body.messages.unshift({ role: 'system', content: role.prompt });
            init = Object.assign({}, init, { body: JSON.stringify(body) });
          }
        }
      }
    } catch (e) { /* 解析失败则原样发送 */ }
    return origFetch(input, init);
  };

  /* ---- 欢迎页文案替换 ----
   * 渲染处: e("welcomeMessageChat250808") 输出主标题。用 MutationObserver 持续
   * 把主标题文本换成当前角色的 welcome；副标题区（首个空会话的说明文字）也在
   * 欢迎页容器内，一并按角色 sub 替换。
   */
  var DEFAULT_WELCOME = '今天有什么可以帮到你？';
  var DEFAULT_SUBS = ['内容由 AI 生成，请仔细甄别'];
  var inRefresh = false; // 防递归：observer 回调里的 DOM 改动会再次触发 observer

  function refreshWelcome() {
    if (inRefresh) return;
    inRefresh = true;
    try { doRefresh(); } finally { inRefresh = false; }
  }

  function doRefresh() {
    var role = getRole(state.current);
    var root = document.querySelector('[class*="welcome-"]') || document.querySelector('.chat-cb0c6c') || document.body;
    if (!root) return;
    // 主标题：遍历文本节点精确匹配
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      var t = node.nodeValue && node.nodeValue.trim();
      if (!t) continue;
      if (t === DEFAULT_WELCOME || Object.keys(ROLES).some(function (k) { return ROLES[k].welcome === t; })) {
        if (node.nodeValue !== role.welcome) node.nodeValue = role.welcome;
      }
    }
    ensureRoleBadge();
  }

  function ensureRoleBadge() {
    var root = document.querySelector('[class*="welcome-"]') || document.querySelector('.chat-cb0c6c');
    if (!root) return;
    var role = getRole(state.current);
    var badge = document.getElementById('ds-role-badge');
    var text = role.emoji + ' 正在与「' + role.name + '」对话';
    if (!badge) {
      // 找文本完全等于欢迎语的最深层节点（标题通常有嵌套）
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      var node, title = null;
      while ((node = walker.nextNode())) {
        if (node.nodeValue && node.nodeValue.trim() === role.welcome) title = node.parentElement;
      }
      if (!title) return;
      badge = document.createElement('div');
      badge.id = 'ds-role-badge';
      title.parentNode.insertBefore(badge, title.nextSibling);
    }
    if (badge.textContent !== text) badge.textContent = text; // 值不变不写，避免触发 observer
  }

  /* ---- 角色选择 UI ----
   * 输入栏上方的角色胶囊，点开原生风格选单面板。
   */
  function ensureUI() {
    if (document.getElementById('ds-role-pill')) return;
    var pill = document.createElement('button');
    pill.id = 'ds-role-pill';
    pill.className = 'ds-role-pill';
    var role = getRole(state.current);
    pill.onclick = openPanel;
    document.body.appendChild(pill);
    updatePill();
  }

  function openPanel() {
    closePanel();
    var panel = document.createElement('div');
    panel.id = 'ds-role-panel';
    panel.className = 'ds-role-panel';
    var html = '<div class="ds-role-header"><span class="ds-role-header-title">选择角色</span><button class="ds-role-x" type="button">✕</button></div>';
    html += '<div class="ds-role-list">';
    Object.keys(ROLES).forEach(function (k) {
      var r = ROLES[k];
      html += '<div class="ds-role-item' + (k === state.current ? ' active' : '') + '" data-role="' + k + '">' +
        '<span class="ds-role-emoji">' + r.emoji + '</span>' +
        '<span class="ds-role-txt"><span class="ds-role-name">' + r.name + '</span><span class="ds-role-sub">' + (r.sub || '') + '</span></span>' +
        '<span class="ds-role-check">✓</span></div>';
    });
    html += '</div>';
    panel.innerHTML = html;
    document.body.appendChild(panel);
    panel.addEventListener('click', function (ev) {
      var item = ev.target.closest('[data-role]');
      if (item) {
        var id = item.getAttribute('data-role');
        state.current = id;
        save();
        refreshWelcome();
        updatePill();
      }
      closePanel();
    });
    panel.querySelector('.ds-role-x').addEventListener('click', closePanel);
    document.addEventListener('click', outsideClose, true);
    setTimeout(function () { document.addEventListener('click', outsideClose); }, 50);
  }

  function outsideClose(ev) {
    var panel = document.getElementById('ds-role-panel');
    if (panel && !panel.contains(ev.target) && ev.target.id !== 'ds-role-pill' && !ev.target.closest('#ds-role-pill')) {
      closePanel();
    }
  }

  function closePanel() {
    var panel = document.getElementById('ds-role-panel');
    if (panel) panel.remove();
    document.removeEventListener('click', outsideClose);
  }

  function updatePill() {
    var pill = document.getElementById('ds-role-pill');
    if (!pill) return;
    var r = getRole(state.current);
    pill.innerHTML = '<span class="ds-pill-emoji">' + r.emoji + '</span><span class="ds-pill-name">' + r.name + '</span><span class="ds-pill-chev">⌄</span>';
  }

  /* ---- 样式 ---- */
  var css = [
    '#ds-role-pill{position:fixed;left:16px;bottom:calc(env(safe-area-inset-bottom,0px) + 152px);z-index:60;display:inline-flex;align-items:center;gap:6px;background:rgba(255,255,255,.07);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);border-radius:999px;padding:6px 13px;font-size:13px;color:#e6e6ea;cursor:pointer;font-family:inherit;-webkit-tap-highlight-color:transparent;white-space:nowrap;transition:background .15s,border-color .15s}',
    '#ds-role-pill:hover{background:rgba(255,255,255,.13);border-color:rgba(255,255,255,.24)}',
    '#ds-role-pill .ds-pill-emoji{font-size:15px}',
    '#ds-role-pill .ds-pill-name{font-weight:500;letter-spacing:.01em}',
    '#ds-role-pill .ds-pill-chev{font-size:11px;color:rgba(255,255,255,.4);line-height:1;margin-top:-2px}',
    '#ds-role-badge{font-size:12.5px;color:#8f8f8f;margin-top:8px;letter-spacing:.02em}',
    '#ds-role-panel{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom,0px) + 20px);max-width:420px;width:calc(100% - 32px);background:rgba(30,30,36,.86);backdrop-filter:blur(24px) saturate(1.3);-webkit-backdrop-filter:blur(24px) saturate(1.3);border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:10px;z-index:9999;box-shadow:0 20px 60px rgba(0,0,0,.55),0 2px 8px rgba(0,0,0,.4);animation:dsRoleIn .18s cubic-bezier(.2,.8,.3,1)}',
    '@keyframes dsRoleIn{from{opacity:0;transform:translateX(-50%) translateY(10px)}to{opacity:1;transform:translateX(-50%) translateY(0)}}',
    '#ds-role-panel .ds-role-header{display:flex;align-items:center;justify-content:space-between;padding:4px 8px 10px}',
    '#ds-role-panel .ds-role-header-title{font-size:13px;color:#8f8f8f;font-weight:500;letter-spacing:.02em}',
    '#ds-role-panel .ds-role-x{width:28px;height:28px;display:flex;align-items:center;justify-content:center;border:none;background:rgba(255,255,255,.06);border-radius:9px;color:#8f8f8f;font-size:13px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .12s,color .12s}',
    '#ds-role-panel .ds-role-x:hover{background:rgba(255,255,255,.14);color:#fff}',
    '#ds-role-panel .ds-role-list{display:flex;flex-direction:column;gap:4px;max-height:56vh;overflow-y:auto}',
    '#ds-role-panel .ds-role-item{display:flex;align-items:center;gap:12px;padding:9px 10px;border-radius:12px;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .12s;border:1px solid transparent}',
    '#ds-role-panel .ds-role-item:hover{background:rgba(255,255,255,.05)}',
    '#ds-role-panel .ds-role-item.active{background:rgba(255,255,255,.08);border-color:rgba(255,255,255,.16)}',
    '#ds-role-panel .ds-role-emoji{font-size:20px;width:38px;height:38px;display:flex;align-items:center;justify-content:center;flex-shrink:0;background:rgba(255,255,255,.06);border-radius:10px}',
    '#ds-role-panel .ds-role-item.active .ds-role-emoji{background:rgba(255,255,255,.12)}',
    '#ds-role-panel .ds-role-txt{flex:1;display:flex;flex-direction:column;gap:1px;min-width:0}',
    '#ds-role-panel .ds-role-name{font-size:14.5px;color:#dcdce0;font-weight:500}',
    '#ds-role-panel .ds-role-item.active .ds-role-name{color:#fff;font-weight:600}',
    '#ds-role-panel .ds-role-sub{font-size:12px;color:#7c7c82;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#ds-role-panel .ds-role-check{font-size:13px;color:#4c8bf5;width:16px;text-align:center;opacity:0;flex-shrink:0}',
    '#ds-role-panel .ds-role-item.active .ds-role-check{opacity:1}'
  ].join('\n');
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  /* ---- 启动 ---- */
  function boot() {
    refreshWelcome();
    ensureUI();
    // 持续监控：切换会话/新对话时刷新欢迎页与胶囊
    var mo = new MutationObserver(function () {
      refreshWelcome();
      ensureUI();
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  // main.js 是 defer，body 存在时也等 DOMContentLoaded，避免抢在 React 挂载前
  document.addEventListener('DOMContentLoaded', boot);
})();
