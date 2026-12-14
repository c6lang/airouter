/*
 * views-playground.js — Playground：Chat Completions / Responses 调试台
 *
 * 依赖：window.AirDOM / window.AirAPI / window.Air
 * 约束：
 *   - 所有接口数据只通过 DOM API / textContent 写入，不拼 innerHTML；
 *   - 不读取、不显示真实 token；复制 curl 只使用 $AIR_TOKEN 占位；
 *   - 无内联事件属性，事件一律 addEventListener（CSP 禁止内联脚本）；
 *   - 视图离开时中止在飞请求；清空只重置消息/输出/错误，不改工具栏设置。
 */
(function () {
  'use strict';

  var DOM = window.AirDOM;
  var API = window.AirAPI;
  var AIR = window.Air;
  if (!DOM || !API || !AIR) {
    if (window.console && typeof window.console.error === 'function') {
      window.console.error('views-playground.js: 缺少 AirDOM / AirAPI / Air 依赖');
    }
    return;
  }

  var instanceSeq = 0;

  /* ---------- 基础工具 ---------- */

  function flatten(value, out) {
    if (value === null || value === undefined || value === false) return;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) flatten(value[i], out);
      return;
    }
    out.push(value);
  }

  function h(tag, attrs) {
    var kids = [];
    for (var i = 2; i < arguments.length; i++) flatten(arguments[i], kids);
    return DOM.h.apply(DOM, [tag, attrs || {}].concat(kids));
  }

  function el(tag, attrs, text) {
    var node = h(tag, attrs || {});
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function isNode(v) {
    return !!(v && typeof v === 'object' && typeof v.nodeType === 'number');
  }

  function safeToast(msg, type, title) {
    try {
      if (typeof DOM.toast === 'function') DOM.toast(msg, type, title);
    } catch (e) { /* toast 失败不影响主流程 */ }
  }

  function nowMs() {
    try {
      if (window.performance && typeof window.performance.now === 'function') {
        return window.performance.now();
      }
    } catch (e) { /* fallthrough */ }
    return Date.now();
  }

  function fmtMsVal(ms) {
    if (typeof DOM.fmtMs === 'function') {
      try {
        var s = DOM.fmtMs(ms);
        if (s !== undefined && s !== null && s !== '') return String(s);
      } catch (e) { /* fallthrough */ }
    }
    var n = Number(ms);
    if (!isFinite(n)) return String(ms);
    if (n < 1000) return Math.round(n) + ' ms';
    return (n / 1000).toFixed(2) + ' s';
  }

  function fmtNumVal(v) {
    if (typeof DOM.fmtNum === 'function') {
      try {
        var s = DOM.fmtNum(v);
        if (s !== undefined && s !== null && s !== '') return String(s);
      } catch (e) { /* fallthrough */ }
    }
    return String(v);
  }

  function fmtTimeVal(ts) {
    if (typeof DOM.fmtTime === 'function') {
      try {
        var s = DOM.fmtTime(ts);
        if (s !== undefined && s !== null && s !== '') return String(s);
      } catch (e) { /* fallthrough */ }
    }
    try {
      return new Date(ts).toLocaleTimeString();
    } catch (e) {
      return String(ts);
    }
  }

  function errorText(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string') return err;
    var parts = [];
    if (err.status !== undefined && err.status !== null && err.status !== '') {
      parts.push('HTTP ' + err.status);
    }
    if (err.code !== undefined && err.code !== null && err.code !== '') {
      parts.push(String(err.code));
    }
    var msg = (err.message !== undefined && err.message !== null)
      ? String(err.message) : String(err);
    var head = parts.join(' · ');
    return head ? head + '：' + msg : msg;
  }

  function serializeError(err) {
    if (!err) return { message: '未知错误' };
    if (typeof err === 'string') return { message: err };
    var out = {};
    if (err.status !== undefined) out.status = err.status;
    if (err.message !== undefined) out.message = String(err.message);
    if (err.type !== undefined) out.type = err.type;
    if (err.code !== undefined) out.code = err.code;
    if (!out.message) out.message = String(err);
    return out;
  }

  function describeApiError(err) {
    var status = (err && err.status !== undefined && err.status !== null)
      ? String(err.status) : '';
    var type = (err && err.type) ? String(err.type) : '';
    var code = (err && err.code) ? String(err.code) : '';
    var msg = (err && err.message !== undefined && err.message !== null)
      ? String(err.message) : (err ? String(err) : '未知错误');
    var title = '请求失败';
    var hint = '';
    if (status === '400') {
      title = '请求无效 (400)';
      hint = '请检查模型名、参数范围与消息格式。';
    } else if (status === '401') {
      title = '未授权 (401)';
      hint = '登录状态或令牌可能无效/过期，请重新登录。';
    } else if (status === '403') {
      title = '禁止访问 (403)';
      hint = '当前账号无权调用该模型或端点。';
    } else if (status === '429') {
      title = '请求过于频繁 (429)';
      hint = '已触发限流或配额，请稍后重试。';
    } else if (status) {
      title = '请求失败 (HTTP ' + status + ')';
    }
    var lines = [];
    if (status) lines.push('HTTP 状态：' + status);
    if (type) lines.push('type：' + type);
    if (code) lines.push('code：' + code);
    lines.push('message：' + msg);
    if (hint) lines.push(hint);
    return { title: title, text: lines.join('\n') };
  }

  function isAbortError(err, ctrl) {
    if (err && (err.name === 'AbortError' ||
      err.code === 'ABORT_ERR' || err.code === 'ABORTED')) return true;
    if (ctrl && ctrl.signal && ctrl.signal.aborted) return true;
    return false;
  }

  function extractUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    function pick(keys) {
      for (var i = 0; i < keys.length; i++) {
        var v = usage[keys[i]];
        if (v !== undefined && v !== null && v !== '') {
          var n = Number(v);
          if (isFinite(n)) return n;
        }
      }
      return null;
    }
    var prompt = pick(['prompt_tokens', 'input_tokens', 'prompt', 'input']);
    var completion = pick(['completion_tokens', 'output_tokens', 'completion', 'output']);
    var total = pick(['total_tokens', 'total']);
    if (total === null && (prompt !== null || completion !== null)) {
      total = (prompt || 0) + (completion || 0);
    }
    if (prompt === null && completion === null && total === null) return null;
    return { prompt: prompt, completion: completion, total: total };
  }

  function normalizeModels(res) {
    var raw = [];
    if (Array.isArray(res)) raw = res;
    else if (res && Array.isArray(res.data)) raw = res.data;
    else if (res && Array.isArray(res.models)) raw = res.models;
    else if (res && Array.isArray(res.items)) raw = res.items;
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i];
      var id = '';
      if (typeof item === 'string') id = item;
      else if (item && typeof item === 'object') {
        id = item.id || item.name || item.model || item.slug || '';
      }
      id = String(id || '').trim();
      if (!id || seen[id]) continue;
      seen[id] = true;
      out.push(id);
    }
    return out;
  }

  function shellQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  function safeJsonView(value) {
    var node = null;
    try {
      if (typeof DOM.jsonView === 'function') node = DOM.jsonView(value);
    } catch (e) { node = null; }
    if (isNode(node)) return node;
    var pre = el('pre', { class: 'pg-json-fallback air-mono' });
    try {
      pre.textContent = JSON.stringify(value, null, 2);
    } catch (e) {
      pre.textContent = String(value);
    }
    return pre;
  }

  function makeBtn(label, opts) {
    opts = opts || {};
    var b = el('button', {
      type: 'button',
      class: 'btn btn-sm pg-btn d-inline-flex align-items-center gap-2 ' +
        (opts.className || 'air-btn-ghost')
    });
    b.title = opts.title || label || '';
    b.setAttribute('aria-label', opts.ariaLabel || opts.title || label || '按钮');
    if (opts.icon) {
      try {
        var ic = DOM.icon(opts.icon, opts.iconSize || 15);
        if (ic) b.appendChild(ic);
      } catch (e) { /* 图标缺失不影响功能 */ }
    }
    if (label) b.appendChild(el('span', {}, label));
    if (typeof opts.onClick === 'function') {
      b.addEventListener('click', opts.onClick);
    }
    if (opts.disabled) b.disabled = true;
    return b;
  }

  function setBtnLabel(btn, label) {
    if (!btn) return;
    var span = btn.querySelector ? btn.querySelector('span') : null;
    if (span) span.textContent = label;
    else btn.textContent = label;
  }

  function appendMetaItem(metaEl, text) {
    if (!metaEl) return;
    metaEl.appendChild(el('span', { class: 'pg-meta-item' }, text));
  }

  /* ---------- 视图渲染 ---------- */

  function renderPlayground(container, ctx) {
    ctx = ctx || {};
    var params = (ctx && ctx.params) ? ctx.params : null;
    var presetModel = '';
    if (params && typeof params.get === 'function') {
      try {
        presetModel = String(params.get('model') || '').trim();
      } catch (e) { presetModel = ''; }
    }

    var uid = 'pg' + (++instanceSeq);
    var state = {
      endpoint: 'chat',
      sending: false,
      controller: null,
      runSeq: 0,
      left: false,
      model: presetModel,
      models: [],
      manualModel: false,
      modelError: '',
      chat: { entries: [], last: null },
      responses: { entries: [], last: null }
    };

    DOM.clear(container);
    var root = el('div', { class: 'pg-view' });

    /* ---- 顶部标题与清空 ---- */
    var clearBtn = makeBtn('清空', {
      className: 'air-btn-ghost pg-clear-btn',
      title: '清空消息、输入、输出与错误（保留工具栏设置）',
      onClick: function () { clearAll(); }
    });
    var head = h('div', { class: 'air-page-head pg-head' },
      h('div', { class: 'pg-head-text' },
        el('h1', { class: 'air-page-title' }, 'Playground'),
        el('p', { class: 'air-page-sub' },
          '在浏览器里调试 Chat Completions 与 Responses，支持流式增量与原始数据查看。')
      ),
      h('div', { class: 'air-toolbar pg-head-actions' }, clearBtn)
    );

    /* ---- 端点切换 ---- */
    var endpointBtns = {};
    var tabWrap = el('div', {
      class: 'nav nav-pills pg-endpoint-tabs',
      role: 'tablist',
      'aria-label': '接口端点'
    });
    function makeTab(key, label) {
      var b = el('button', {
        type: 'button',
        class: 'nav-link pg-endpoint-tab',
        role: 'tab'
      }, label);
      b.addEventListener('click', function () { switchEndpoint(key); });
      endpointBtns[key] = b;
      tabWrap.appendChild(b);
    }
    makeTab('chat', 'Chat Completions');
    makeTab('responses', 'Responses');

    /* ---- 模型选择（下拉 + 手动回退） ---- */
    var modelSelect = el('select', {
      class: 'form-select form-select-sm pg-select',
      'aria-label': '选择模型'
    });
    var loadingOpt = el('option', { value: '' }, '加载模型…');
    loadingOpt.disabled = true;
    loadingOpt.selected = true;
    modelSelect.appendChild(loadingOpt);

    var modelInput = el('input', {
      type: 'text',
      class: 'form-control form-control-sm pg-model-input',
      placeholder: '输入模型 ID（如 gpt-4o-mini）',
      'aria-label': '手动输入模型 ID'
    });
    modelInput.hidden = true;

    var modelToggle = makeBtn('手动输入', {
      className: 'air-btn-ghost pg-model-toggle',
      title: '切换模型下拉 / 手动输入',
      onClick: function () { toggleManual(); }
    });
    var modelHint = el('div', { class: 'air-hint pg-model-hint' },
      '正在加载模型列表…');

    var modelRow = h('div', { class: 'pg-model-row' },
      modelSelect, modelInput, modelToggle
    );
    var modelGroup = h('div', { class: 'pg-field pg-field-model' },
      el('label', { class: 'pg-field-label' }, '模型'),
      modelRow,
      modelHint
    );

    function hasOption(id) {
      for (var i = 0; i < modelSelect.options.length; i++) {
        if (modelSelect.options[i].value === id) return true;
      }
      return false;
    }

    function appendOption(id) {
      var opt = el('option', { value: id }, id);
      modelSelect.appendChild(opt);
      return opt;
    }

    function updateModelHint() {
      if (state.modelError) {
        modelHint.textContent = state.modelError;
        return;
      }
      if (state.manualModel) {
        if (state.models.length) {
          modelHint.textContent = '手动输入模式；共 ' + state.models.length +
            ' 个模型可切换下拉选择。';
        } else {
          modelHint.textContent = '手动输入模型 ID（例如 gpt-4o-mini 或管理员配置的模型名）。';
        }
      } else if (state.models.length) {
        modelHint.textContent = '共 ' + state.models.length +
          ' 个模型可选；也可点击「手动输入」覆盖。';
      } else {
        modelHint.textContent = '正在加载模型列表…';
      }
    }

    function applyModelMode() {
      if (state.manualModel) {
        modelSelect.hidden = true;
        modelInput.hidden = false;
        setBtnLabel(modelToggle, '使用下拉');
      } else {
        modelSelect.hidden = false;
        modelInput.hidden = true;
        setBtnLabel(modelToggle, '手动输入');
      }
    }

    function toggleManual(force) {
      var next = (force === undefined) ? !state.manualModel : !!force;
      if (next === state.manualModel) return;
      if (next) {
        var cur = String(modelSelect.value || '').trim();
        if (cur) {
          modelInput.value = cur;
          state.model = cur;
        } else if (!String(modelInput.value || '').trim() && state.model) {
          modelInput.value = state.model;
        }
      } else {
        var val = String(modelInput.value || '').trim();
        if (val) {
          if (!hasOption(val)) appendOption(val);
          modelSelect.value = val;
          state.model = val;
        }
      }
      state.manualModel = next;
      applyModelMode();
      updateModelHint();
    }

    function getModel() {
      if (state.manualModel) return String(modelInput.value || '').trim();
      return String(modelSelect.value || '').trim();
    }

    modelSelect.addEventListener('change', function () {
      var v = String(modelSelect.value || '').trim();
      if (v) state.model = v;
    });
    modelInput.addEventListener('input', function () {
      state.model = String(modelInput.value || '').trim();
    });

    function populateModels(list) {
      DOM.clear(modelSelect);
      if (!list.length) {
        var noneOpt = el('option', { value: '' }, '（无可用模型列表）');
        noneOpt.disabled = true;
        modelSelect.appendChild(noneOpt);
        state.manualModel = true;
        applyModelMode();
        if (!String(modelInput.value || '').trim()) {
          if (presetModel) modelInput.value = presetModel;
          else if (state.model) modelInput.value = state.model;
        }
        updateModelHint();
        return;
      }
      for (var i = 0; i < list.length; i++) appendOption(list[i]);
      var target = state.model || presetModel || '';
      if (target) {
        if (!hasOption(target)) appendOption(target);
        modelSelect.value = target;
        state.model = target;
      } else {
        modelSelect.value = list[0];
        state.model = list[0];
      }
      if (state.manualModel && !String(modelInput.value || '').trim()) {
        modelInput.value = state.model;
      }
      applyModelMode();
      updateModelHint();
    }

    function handleModelsError(err) {
      state.models = [];
      state.modelError = '模型列表加载失败（' + errorText(err) +
        '），已切换为手动输入。';
      populateModels([]);
    }

    function loadModels() {
      if (typeof API.models !== 'function') {
        state.modelError = '当前客户端未提供模型列表接口，请手动输入模型 ID。';
        populateModels([]);
        return;
      }
      var p = null;
      try {
        p = API.models();
      } catch (err) {
        handleModelsError(err);
        return;
      }
      Promise.resolve(p).then(function (res) {
        if (state.left) return;
        var list = normalizeModels(res);
        state.models = list;
        if (!list.length) {
          state.modelError = '模型列表为空，已切换为手动输入模型 ID。';
          populateModels([]);
          return;
        }
        state.modelError = '';
        populateModels(list);
      }).catch(function (err) {
        if (state.left) return;
        handleModelsError(err);
      });
    }

    /* ---- 温度 / max_tokens / stream ---- */
    var tempInput = el('input', {
      type: 'number',
      class: 'form-control form-control-sm pg-num',
      min: '0',
      max: '2',
      step: '0.1',
      'aria-label': '温度 temperature'
    });
    tempInput.value = '0.7';
    var tempGroup = h('div', { class: 'pg-field pg-field-temp' },
      el('label', { class: 'pg-field-label' }, '温度'),
      tempInput
    );

    var maxTokensInput = el('input', {
      type: 'number',
      class: 'form-control form-control-sm pg-num',
      min: '1',
      step: '1',
      placeholder: '可选',
      'aria-label': '最大输出 token 数 max_tokens'
    });
    var maxTokensGroup = h('div', { class: 'pg-field pg-field-max-tokens' },
      el('label', { class: 'pg-field-label' }, 'max_tokens'),
      maxTokensInput
    );
    var chatOnlyEls = [tempGroup, maxTokensGroup];

    var streamCb = el('input', {
      type: 'checkbox',
      class: 'form-check-input',
      id: uid + '-stream'
    });
    streamCb.checked = true;
    var streamGroup = h('div', { class: 'form-check form-switch pg-switch' },
      streamCb,
      el('label', { class: 'form-check-label', for: uid + '-stream' }, '流式')
    );

    var toolbarCard = h('div', { class: 'air-card pg-toolbar-card' },
      h('div', { class: 'pg-toolbar-row' },
        h('div', { class: 'pg-field pg-field-endpoint' },
          el('span', { class: 'pg-field-label' }, '端点'),
          tabWrap
        ),
        modelGroup,
        tempGroup,
        maxTokensGroup,
        streamGroup
      )
    );

    /* ---- System prompt / Instructions ---- */
    var chatSystemInput = el('textarea', {
      class: 'form-control form-control-sm pg-textarea pg-system-input',
      rows: '2',
      placeholder: '可选：设定 system 提示词（例如 You are a helpful assistant.）',
      'aria-label': 'System prompt'
    });
    var chatConfig = h('div', { class: 'pg-config-group pg-chat-only' },
      el('label', { class: 'pg-field-label' }, 'System prompt（可选）'),
      chatSystemInput
    );

    var responsesInstructionsInput = el('textarea', {
      class: 'form-control form-control-sm pg-textarea pg-instructions-input',
      rows: '2',
      placeholder: '可选：Responses 的 instructions',
      'aria-label': 'Responses instructions'
    });
    var respConfig = h('div', { class: 'pg-config-group pg-responses-only' },
      el('label', { class: 'pg-field-label' }, 'Instructions（可选）'),
      responsesInstructionsInput
    );

    /* ---- 会话区 ---- */
    var messagesEl = el('div', {
      class: 'pg-messages',
      role: 'log',
      'aria-live': 'polite',
      'aria-label': '对话消息'
    });

    var headStatusDot = el('span', {
      class: 'pg-dot is-idle',
      'aria-hidden': 'true'
    });
    var headStatusText = el('span', { class: 'pg-status-text' }, '就绪');
    var spinnerEl = el('span', {
      class: 'spinner-border spinner-border-sm pg-spinner',
      role: 'status',
      'aria-hidden': 'true'
    });
    spinnerEl.hidden = true;
    var headEndpointLabel = el('span', { class: 'pg-head-endpoint air-mono' },
      'Chat Completions');

    var chatHead = h('div', { class: 'pg-chat-head' },
      h('div', { class: 'pg-chat-head-left' },
        el('span', { class: 'pg-chat-title' }, '会话'),
        headEndpointLabel,
        spinnerEl,
        headStatusDot,
        headStatusText
      )
    );

    var errorArea = el('div', { class: 'pg-error-area', role: 'alert' });

    /* ---- 输入区 ---- */
    var chatInput = el('textarea', {
      class: 'form-control pg-textarea pg-input pg-chat-input',
      rows: '3',
      placeholder: '输入消息；Enter 发送，Shift+Enter 换行',
      'aria-label': 'Chat 用户消息输入'
    });
    var responsesInput = el('textarea', {
      class: 'form-control pg-textarea pg-input pg-responses-input',
      rows: '4',
      placeholder: '输入 Responses 的 input；Ctrl/⌘+Enter 发送',
      'aria-label': 'Responses input'
    });
    responsesInput.hidden = true;

    var abortBtn = makeBtn('中止', {
      className: 'air-btn-ghost pg-abort-btn',
      title: '中止当前请求',
      onClick: function () { abortCurrent(); }
    });
    abortBtn.hidden = true;

    var sendBtn = makeBtn('发送', {
      className: 'air-btn-primary pg-send-btn',
      title: '发送请求',
      onClick: function () { send(); }
    });
    var composerHint = el('span', { class: 'air-hint pg-composer-hint' },
      'Enter 发送 · Shift+Enter 换行');

    var composer = h('div', { class: 'pg-composer' },
      h('div', { class: 'pg-composer-inputs' }, chatInput, responsesInput),
      h('div', { class: 'pg-composer-actions' },
        composerHint,
        h('div', { class: 'pg-composer-btns' }, abortBtn, sendBtn)
      )
    );

    chatInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing &&
        !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        ev.preventDefault();
        send();
      }
    });
    responsesInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        send();
      }
    });

    var mainCard = h('div', { class: 'air-card pg-chat-card' },
      chatHead,
      h('div', { class: 'pg-config-strip' }, chatConfig, respConfig),
      messagesEl,
      errorArea,
      composer
    );

    /* ---- 侧栏：原始数据 / curl ---- */
    var rawBody = el('div', { class: 'pg-raw-body' });
    var rawDetails = h('details', { class: 'pg-raw-details' },
      el('summary', { class: 'pg-raw-summary' }, '最近一次 raw / events'),
      rawBody
    );
    var copyCurlBtn = makeBtn('复制 curl', {
      icon: 'copy',
      className: 'air-btn-primary pg-copy-curl',
      title: '复制当前请求的 curl 示例（Authorization 使用 $AIR_TOKEN 占位）',
      onClick: function () { copyCurl(); }
    });
    var sideCard = h('div', { class: 'air-card pg-side-card' },
      el('div', { class: 'pg-side-title' }, '调试与原始数据'),
      el('p', { class: 'air-hint pg-side-hint' },
        '查看最近一次响应的 raw / events；curl 示例只含 $AIR_TOKEN 占位，不显示真实令牌。'),
      h('div', { class: 'pg-side-actions' }, copyCurlBtn),
      rawDetails
    );

    var workspace = h('div', { class: 'pg-workspace' }, mainCard, sideCard);
    root.appendChild(head);
    root.appendChild(toolbarCard);
    root.appendChild(workspace);
    container.appendChild(root);

    /* ---- 状态与 UI 辅助 ---- */
    function focusActiveInput() {
      var input = state.endpoint === 'chat' ? chatInput : responsesInput;
      if (input && typeof input.focus === 'function') {
        try { input.focus(); } catch (e) { /* ignore */ }
      }
    }

    function focusControl(ctrl) {
      if (ctrl && typeof ctrl.focus === 'function') {
        try { ctrl.focus(); } catch (e) { /* ignore */ }
      }
    }

    function setStatus(text, kind) {
      if (headStatusText) headStatusText.textContent = text;
      if (headStatusDot) {
        headStatusDot.className = 'pg-dot ' + (kind ? 'is-' + kind : 'is-idle');
      }
    }

    function setSendingUI(sending) {
      state.sending = !!sending;
      if (spinnerEl) spinnerEl.hidden = !sending;
      if (abortBtn) {
        abortBtn.hidden = !sending;
        abortBtn.disabled = false;
      }
      if (sendBtn) sendBtn.disabled = !!sending;
      if (endpointBtns.chat) endpointBtns.chat.disabled = !!sending;
      if (endpointBtns.responses) endpointBtns.responses.disabled = !!sending;
      if (root && typeof root.setAttribute === 'function') {
        root.setAttribute('aria-busy', sending ? 'true' : 'false');
      }
    }

    function finishSending() {
      state.controller = null;
      setSendingUI(false);
    }

    function abortCurrent() {
      var ctrl = state.controller;
      if (ctrl && typeof ctrl.abort === 'function') {
        try { ctrl.abort(); } catch (e) { /* ignore */ }
      }
      if (abortBtn) abortBtn.disabled = true;
    }

    function scrollToBottom() {
      try {
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } catch (e) { /* ignore */ }
    }

    function appendAlert(text, variant, title) {
      DOM.clear(errorArea);
      var box = null;
      try {
        if (typeof DOM.alertBox === 'function') {
          box = DOM.alertBox(text, variant || 'danger', title);
        }
      } catch (e) { box = null; }
      if (!isNode(box)) {
        box = el('div', {
          class: 'alert alert-' + (variant || 'danger') + ' pg-alert-fallback',
          role: 'alert'
        }, text);
      }
      errorArea.appendChild(box);
    }

    function showError(errOrMsg, title) {
      var text = (typeof errOrMsg === 'string')
        ? errOrMsg : errorText(errOrMsg);
      appendAlert(text, 'danger', title || '请求失败');
    }

    function showApiError(err) {
      var info = describeApiError(err);
      appendAlert(info.text, 'danger', info.title);
    }

    /* ---- 消息渲染 ---- */
    function updateEntryDom(entry) {
      if (!entry) return;
      if (entry._contentEl) {
        var text = entry.content;
        if ((text === undefined || text === null || text === '') &&
          entry.role === 'assistant' && entry.status !== 'streaming') {
          if (entry.status === 'error') text = '（无内容）';
          else if (entry.status === 'aborted') text = '（已中止，无生成内容）';
        }
        entry._contentEl.textContent = (text === undefined || text === null)
          ? '' : String(text);
      }
      if (entry._bubbleEl) {
        if (entry.role === 'assistant') {
          if (entry.status === 'streaming') entry._bubbleEl.classList.add('is-streaming');
          else entry._bubbleEl.classList.remove('is-streaming');
          if (entry.status === 'error') entry._bubbleEl.classList.add('is-error');
          else entry._bubbleEl.classList.remove('is-error');
          if (entry.status === 'aborted') entry._bubbleEl.classList.add('is-aborted');
          else entry._bubbleEl.classList.remove('is-aborted');
        }
      }
      if (entry._metaEl) {
        DOM.clear(entry._metaEl);
        if (entry.role === 'assistant') renderEntryMeta(entry);
      }
    }

    function renderEntryMeta(entry) {
      var metaEl = entry._metaEl;
      if (!metaEl) return;
      var statusMap = {
        streaming: { text: '生成中…', cls: 'is-streaming' },
        ok: { text: '完成', cls: 'is-ok' },
        error: { text: '失败', cls: 'is-error' },
        aborted: { text: '已中止', cls: 'is-aborted' }
      };
      var sm = statusMap[entry.status] || { text: '', cls: 'is-idle' };
      if (sm.text) {
        metaEl.appendChild(h('span', { class: 'pg-meta-status' },
          el('span', { class: 'pg-dot ' + sm.cls, 'aria-hidden': 'true' }),
          el('span', {}, sm.text)
        ));
      }
      var meta = entry.meta || {};
      if (meta.ms !== undefined && meta.ms !== null) {
        appendMetaItem(metaEl, '耗时 ' + fmtMsVal(meta.ms));
      }
      if (meta.status !== undefined && meta.status !== null && meta.status !== '') {
        appendMetaItem(metaEl, 'HTTP ' + String(meta.status));
      }
      var usage = extractUsage(meta.usage);
      if (usage) {
        appendMetaItem(metaEl, 'prompt ' +
          (usage.prompt === null ? '—' : fmtNumVal(usage.prompt)));
        appendMetaItem(metaEl, 'completion ' +
          (usage.completion === null ? '—' : fmtNumVal(usage.completion)));
        appendMetaItem(metaEl, 'total ' +
          (usage.total === null ? '—' : fmtNumVal(usage.total)));
      } else if (entry.status === 'ok') {
        appendMetaItem(metaEl, 'usage —');
      }
    }

    function makeEntryRow(entry) {
      var isUser = entry.role === 'user';
      var bubble = el('div', {
        class: 'pg-bubble ' + (isUser ? 'pg-bubble-user' : 'pg-bubble-assistant')
      });
      var roleLabel = el('div', { class: 'pg-msg-role' },
        el('span', { class: 'pg-role-text' }, isUser ? 'USER' : 'ASSISTANT')
      );
      var contentEl = el('div', { class: 'pg-msg-content' });
      var metaEl = el('div', { class: 'pg-msg-meta air-mono' });
      bubble.appendChild(roleLabel);
      bubble.appendChild(contentEl);
      bubble.appendChild(metaEl);
      var row = h('div', {
        class: 'pg-msg ' + (isUser ? 'pg-msg-user' : 'pg-msg-assistant')
      }, bubble);
      entry._row = row;
      entry._bubbleEl = bubble;
      entry._contentEl = contentEl;
      entry._metaEl = metaEl;
      updateEntryDom(entry);
      return row;
    }

    function renderMessages() {
      DOM.clear(messagesEl);
      var epState = state[state.endpoint];
      if (!epState.entries.length) {
        var empty = null;
        try {
          if (typeof DOM.emptyState === 'function') {
            empty = DOM.emptyState({
              icon: 'chat',
              title: '开始对话',
              text: state.endpoint === 'chat'
                ? '选择模型并输入消息，Enter 发送、Shift+Enter 换行。'
                : '输入 Responses 的 input 与可选 instructions，点击发送。'
            });
          }
        } catch (e) { empty = null; }
        if (isNode(empty)) messagesEl.appendChild(empty);
        else {
          messagesEl.appendChild(el('div', { class: 'pg-empty-fallback' },
            '开始对话：输入内容后点击发送。'));
        }
        return;
      }
      for (var i = 0; i < epState.entries.length; i++) {
        messagesEl.appendChild(makeEntryRow(epState.entries[i]));
      }
      scrollToBottom();
    }

    /* ---- 原始数据 ---- */
    function makeRawSub(label, value, emptyText, open) {
      var d = el('details', { class: 'pg-raw-sub' });
      if (open) d.open = true;
      d.appendChild(el('summary', { class: 'pg-raw-sub-summary' }, label));
      var body = el('div', { class: 'pg-raw-sub-body' });
      if (value === null || value === undefined) {
        body.appendChild(el('div', { class: 'air-muted pg-raw-empty' },
          emptyText || '无数据'));
      } else {
        body.appendChild(safeJsonView(value));
      }
      d.appendChild(body);
      return d;
    }

    function renderRaw() {
      DOM.clear(rawBody);
      var epState = state[state.endpoint];
      var last = epState.last;
      if (!last) {
        rawBody.appendChild(el('div', { class: 'air-muted pg-raw-empty' },
          '发送请求后这里会显示最近一次 raw 与 events。'));
        return;
      }
      var label = last.endpoint === 'responses' ? 'Responses' : 'Chat Completions';
      if (last.at) label += ' · ' + fmtTimeVal(last.at);
      rawBody.appendChild(el('div', { class: 'pg-raw-meta air-mono' }, label));
      rawBody.appendChild(makeRawSub('raw', last.raw, '无 raw 数据', true));
      var evs = [];
      if (Array.isArray(last.events)) evs = last.events;
      else if (last.events !== undefined && last.events !== null) evs = [last.events];
      rawBody.appendChild(makeRawSub('events (' + evs.length + ')',
        evs.length ? evs : null, '无流式事件', false));
    }

    /* ---- 端点切换 ---- */
    function applyEndpointUI() {
      var isChat = state.endpoint === 'chat';
      for (var k in endpointBtns) {
        if (!Object.prototype.hasOwnProperty.call(endpointBtns, k)) continue;
        var b = endpointBtns[k];
        if (k === state.endpoint) b.classList.add('active');
        else b.classList.remove('active');
        b.setAttribute('aria-selected', k === state.endpoint ? 'true' : 'false');
      }
      for (var i = 0; i < chatOnlyEls.length; i++) {
        chatOnlyEls[i].hidden = !isChat;
      }
      chatConfig.hidden = !isChat;
      respConfig.hidden = isChat;
      chatInput.hidden = !isChat;
      responsesInput.hidden = isChat;
      headEndpointLabel.textContent = isChat ? 'Chat Completions' : 'Responses';
      composerHint.textContent = isChat
        ? 'Enter 发送 · Shift+Enter 换行'
        : 'Ctrl/⌘+Enter 发送';
    }

    function switchEndpoint(key) {
      if (state.sending) return;
      if (key !== 'chat' && key !== 'responses') return;
      if (state.endpoint === key) return;
      state.endpoint = key;
      DOM.clear(errorArea);
      applyEndpointUI();
      renderMessages();
      renderRaw();
      focusActiveInput();
    }

    /* ---- 清空 ---- */
    function clearAll() {
      abortCurrent();
      state.runSeq++;
      finishSending();
      DOM.clear(errorArea);
      state.chat.entries = [];
      state.responses.entries = [];
      state.chat.last = null;
      state.responses.last = null;
      chatSystemInput.value = '';
      chatInput.value = '';
      responsesInstructionsInput.value = '';
      responsesInput.value = '';
      setStatus('就绪', 'idle');
      renderMessages();
      renderRaw();
      focusActiveInput();
    }

    /* ---- 发送 ---- */
    function buildChatMessages(currentText, epState) {
      var out = [];
      var sys = String(chatSystemInput.value || '').trim();
      if (sys) out.push({ role: 'system', content: sys });
      for (var i = 0; i < epState.entries.length; i++) {
        var e = epState.entries[i];
        if (e.ok && (e.role === 'user' || e.role === 'assistant')) {
          out.push({ role: e.role, content: String(e.content || '') });
        }
      }
      out.push({ role: 'user', content: currentText });
      return out;
    }

    function handleFailure(err, endpoint, epState, assistantEntry, ctrl,
      runId, started, events) {
      if (runId !== state.runSeq) return;
      var elapsed = nowMs() - started;
      finishSending();
      if (isAbortError(err, ctrl)) {
        assistantEntry.status = 'aborted';
        assistantEntry.ok = false;
        assistantEntry.meta = { ms: elapsed };
        updateEntryDom(assistantEntry);
        setStatus('已中止', 'aborted');
        epState.last = {
          raw: { aborted: true },
          events: events.slice(),
          endpoint: endpoint,
          at: Date.now()
        };
        renderRaw();
        return;
      }
      assistantEntry.status = 'error';
      assistantEntry.ok = false;
      assistantEntry.meta = {
        ms: elapsed,
        status: (err && err.status !== undefined) ? err.status : undefined
      };
      updateEntryDom(assistantEntry);
      setStatus('失败', 'error');
      showApiError(err);
      epState.last = {
        raw: { error: serializeError(err) },
        events: events.slice(),
        endpoint: endpoint,
        at: Date.now()
      };
      renderRaw();
    }

    function send() {
      if (state.sending) return;
      var endpoint = state.endpoint;
      var epState = state[endpoint];
      var inputEl = endpoint === 'chat' ? chatInput : responsesInput;
      var rawText = String(inputEl.value || '');
      var text = rawText.trim();
      if (!text) {
        safeToast('请输入消息内容', 'warn');
        focusActiveInput();
        return;
      }
      var model = getModel();
      if (!model) {
        showError(new Error('请先选择或输入模型 ID'), '缺少模型');
        safeToast('请先选择或输入模型', 'warn');
        if (state.manualModel) focusControl(modelInput);
        else focusControl(modelSelect);
        return;
      }

      var temperature = 0.7;
      var maxTokens;
      if (endpoint === 'chat') {
        var tRaw = String(tempInput.value || '').trim();
        if (tRaw !== '') {
          temperature = Number(tRaw);
          if (!isFinite(temperature) || temperature < 0 || temperature > 2) {
            showError(new Error('temperature 必须是 0 到 2 之间的数字'), '参数无效');
            focusControl(tempInput);
            return;
          }
        }
        var mRaw = String(maxTokensInput.value || '').trim();
        if (mRaw !== '') {
          maxTokens = Number(mRaw);
          if (!isFinite(maxTokens) || maxTokens <= 0 ||
            Math.floor(maxTokens) !== maxTokens) {
            showError(new Error('max_tokens 必须是正整数'), '参数无效');
            focusControl(maxTokensInput);
            return;
          }
        }
      }

      DOM.clear(errorArea);
      var stream = !!streamCb.checked;
      var runId = ++state.runSeq;
      var ctrl = null;
      try {
        if (typeof AbortController !== 'undefined') ctrl = new AbortController();
      } catch (e) { ctrl = null; }
      state.controller = ctrl;
      setSendingUI(true);
      setStatus('生成中…', 'streaming');

      var userEntry = {
        role: 'user', content: text, ok: false, status: 'ok', meta: null
      };
      var assistantEntry = {
        role: 'assistant', content: '', ok: false,
        status: 'streaming', meta: {}
      };
      epState.entries.push(userEntry, assistantEntry);
      renderMessages();

      var events = [];
      var started = nowMs();
      var onDelta = function (delta, ev) {
        if (runId !== state.runSeq) return;
        if (delta !== undefined && delta !== null) {
          assistantEntry.content += String(delta);
        }
        if (ev !== undefined && ev !== null) events.push(ev);
        if (assistantEntry._contentEl) {
          assistantEntry._contentEl.textContent = assistantEntry.content;
        }
        scrollToBottom();
      };

      var req = null;
      try {
        if (endpoint === 'chat') {
          var chatOpts = {
            model: model,
            messages: buildChatMessages(text, epState),
            temperature: temperature,
            stream: stream
          };
          if (maxTokens !== undefined) chatOpts.max_tokens = maxTokens;
          if (ctrl) chatOpts.signal = ctrl.signal;
          req = API.chat(chatOpts, onDelta);
        } else {
          var respOpts = { model: model, input: text, stream: stream };
          var instructions = String(responsesInstructionsInput.value || '').trim();
          if (instructions) respOpts.instructions = instructions;
          if (ctrl) respOpts.signal = ctrl.signal;
          req = API.responses(respOpts, onDelta);
        }
      } catch (err) {
        handleFailure(err, endpoint, epState, assistantEntry, ctrl,
          runId, started, events);
        return;
      }

      Promise.resolve(req).then(function (result) {
        if (runId !== state.runSeq) return;
        var elapsed = nowMs() - started;
        var content = assistantEntry.content;
        if (result && typeof result.content === 'string' &&
          result.content.length > 0) {
          content = result.content;
        }
        assistantEntry.content = content;
        assistantEntry.ok = true;
        assistantEntry.status = 'ok';
        userEntry.ok = true;
        var usage = null;
        if (result && result.usage !== undefined && result.usage !== null) {
          usage = result.usage;
        } else if (result && result.raw && result.raw.usage) {
          usage = result.raw.usage;
        }
        var statusVal;
        if (result && result.status !== undefined && result.status !== null) {
          statusVal = result.status;
        } else if (result && result.raw &&
          result.raw.status !== undefined && result.raw.status !== null) {
          statusVal = result.raw.status;
        }
        assistantEntry.meta = { ms: elapsed, status: statusVal, usage: usage };
        if (result && result.events !== undefined && events.length === 0) {
          events = Array.isArray(result.events) ? result.events.slice()
            : [result.events];
        }
        epState.last = {
          raw: (result && result.raw !== undefined) ? result.raw : result,
          events: events.slice(),
          endpoint: endpoint,
          at: Date.now()
        };
        finishSending();
        updateEntryDom(assistantEntry);
        scrollToBottom();
        setStatus('完成', 'ok');
        if (String(inputEl.value || '').trim() === text) inputEl.value = '';
        renderRaw();
      }).catch(function (err) {
        if (runId !== state.runSeq) return;
        handleFailure(err, endpoint, epState, assistantEntry, ctrl,
          runId, started, events);
      });
    }

    /* ---- 复制 curl ---- */
    function buildCurl() {
      var endpoint = state.endpoint;
      var model = getModel() || 'YOUR_MODEL';
      var stream = !!streamCb.checked;
      var origin = 'http://127.0.0.1:8080';
      try {
        if (window.location && window.location.origin &&
          window.location.origin !== 'null') {
          origin = window.location.origin;
        }
      } catch (e) { /* keep fallback */ }
      var url = origin + (endpoint === 'chat'
        ? '/v1/chat/completions' : '/v1/responses');
      var body = { model: model };
      if (endpoint === 'chat') {
        var msgs = [];
        var sys = String(chatSystemInput.value || '').trim();
        if (sys) msgs.push({ role: 'system', content: sys });
        var entries = state.chat.entries;
        for (var i = 0; i < entries.length; i++) {
          var e = entries[i];
          if (e.ok && (e.role === 'user' || e.role === 'assistant')) {
            msgs.push({ role: e.role, content: String(e.content || '') });
          }
        }
        var text = String(chatInput.value || '').trim();
        if (text) msgs.push({ role: 'user', content: text });
        if (!msgs.length) msgs.push({ role: 'user', content: 'Hello' });
        body.messages = msgs;
        var tRaw = String(tempInput.value || '').trim();
        var temp = tRaw === '' ? 0.7 : Number(tRaw);
        if (isFinite(temp)) body.temperature = temp;
        var mRaw = String(maxTokensInput.value || '').trim();
        if (mRaw !== '' && isFinite(Number(mRaw)) && Number(mRaw) > 0) {
          body.max_tokens = Number(mRaw);
        }
        body.stream = stream;
      } else {
        var instr = String(responsesInstructionsInput.value || '').trim();
        if (instr) body.instructions = instr;
        body.input = String(responsesInput.value || '').trim() || 'Hello';
        body.stream = stream;
      }
      var json = JSON.stringify(body);
      var lines = [
        'curl -sS -X POST ' + shellQuote(url) + ' \\',
        '  -H ' + shellQuote('Content-Type: application/json') + ' \\',
        '  -H "Authorization: Bearer $AIR_TOKEN" \\',
        '  -d ' + shellQuote(json)
      ];
      return lines.join('\n');
    }

    function copyCurl() {
      var curl = buildCurl();
      try {
        var r = DOM.copy(curl, '已复制 curl');
        if (r && typeof r.then === 'function') {
          r.catch(function () {
            safeToast('复制失败，请手动选择并复制', 'error');
          });
        }
      } catch (e) {
        safeToast('复制失败，请手动选择并复制', 'error');
      }
    }

    /* ---- 生命周期 ---- */
    if (AIR && typeof AIR.onLeave === 'function') {
      AIR.onLeave(function () {
        state.left = true;
        state.runSeq++;
        abortCurrent();
      });
    }

    applyEndpointUI();
    applyModelMode();
    updateModelHint();
    renderMessages();
    renderRaw();
    loadModels();
  }

  AIR.registerView('playground', {
    title: 'Playground',
    icon: 'chat',
    group: '数据面',
    minRole: 'user',
    nav: true,
    render: renderPlayground
  });
})();
