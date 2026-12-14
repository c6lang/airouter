/*
 * views-user.js — 用户自助视图：profile / keys / models / usage
 *
 * 依赖（见 docs/WEB.md §3.2–§3.4）：
 *   window.AirDOM / window.AirAPI / window.Air
 * 约束：
 *   - 所有动态文本走 DOM API（textContent / AirDOM.h），不拼 innerHTML；
 *   - 一次性 secret 只存在于密钥模态框闭包与 DOM 中，不写 storage/日志；
 *   - 不伪造数据：user.models / user.usage 返回 UNSUP 时显式说明。
 */
(function () {
  'use strict';

  var DOM = window.AirDOM;
  var API = window.AirAPI;
  var AIR = window.Air;
  if (!DOM || !API || !AIR) {
    if (window.console && typeof window.console.error === 'function') {
      window.console.error('views-user.js: 缺少 AirDOM / AirAPI / Air 依赖');
    }
    return;
  }

  var ROLE_LABELS = {
    user: '普通用户',
    admin: '管理员',
    superadmin: '超级管理员'
  };
  var ROLE_VARIANTS = {
    user: 'info',
    admin: 'warning',
    superadmin: 'danger'
  };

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

  function isNode(v) {
    return !!(v && typeof v === 'object' && typeof v.nodeType === 'number');
  }

  function btn(label, opts) {
    opts = opts || {};
    var b = h('button', {
      type: 'button',
      class: 'btn btn-sm u-btn d-inline-flex align-items-center gap-2 ' +
        (opts.className || 'air-btn-ghost')
    });
    if (opts.title || label) b.title = opts.title || label;
    b.setAttribute('aria-label', opts.ariaLabel || opts.title || label || '按钮');
    if (opts.icon) {
      try {
        b.appendChild(DOM.icon(opts.icon, opts.iconSize || 15));
      } catch (e) { /* 图标缺失不影响功能 */ }
    }
    if (label) {
      var span = h('span', { text: String(label) });
      if (opts.icon) span.className = 'u-btn-label';
      b.appendChild(span);
    }
    if (typeof opts.onClick === 'function') {
      b.addEventListener('click', function (ev) {
        opts.onClick(ev, b);
      });
    }
    if (opts.disabled) b.disabled = true;
    return b;
  }

  function refreshBtn(onClick, label) {
    return btn(label || '刷新', {
      icon: 'refresh',
      title: '刷新数据',
      onClick: onClick
    });
  }

  function pageHead(title, subtitle, actions) {
    var left = h('div', { class: 'u-page-head-text' },
      h('h1', { class: 'air-page-title', text: title })
    );
    if (subtitle) {
      left.appendChild(h('p', { class: 'air-page-sub', text: subtitle }));
    }
    var right = h('div', { class: 'air-toolbar u-page-actions' });
    var list = Array.isArray(actions) ? actions : (actions ? [actions] : []);
    for (var i = 0; i < list.length; i++) {
      if (list[i]) right.appendChild(list[i]);
    }
    return h('div', { class: 'air-page-head u-page-head' }, left, right);
  }

  function bindAlive() {
    var state = { alive: true };
    if (typeof AIR.onLeave === 'function') {
      AIR.onLeave(function () {
        state.alive = false;
      });
    }
    return state;
  }

  function go(ctx, path) {
    if (AIR && typeof AIR.navigate === 'function') {
      AIR.navigate(path);
      return;
    }
    if (ctx && typeof ctx.navigate === 'function') {
      ctx.navigate(path);
      return;
    }
    window.location.hash = '#' + path;
  }

  function showLoading(area, text) {
    DOM.clear(area);
    area.appendChild(DOM.loadingBlock(text || '加载中…'));
  }

  function errorText(err) {
    if (!err) return '未知错误';
    var code = err.code ? String(err.code) : '';
    var msg = err.message ? String(err.message) : String(err);
    if (code && msg.indexOf(code) !== 0) return code + ': ' + msg;
    return msg || '未知错误';
  }

  function isUnsup(err) {
    if (!err) return false;
    if (err.code === 'UNSUP') return true;
    if (typeof err.message === 'string' && /^UNSUP\b/.test(err.message)) return true;
    return false;
  }

  function showError(area, err, onRetry, title) {
    DOM.clear(area);
    var wrap = h('div', { class: 'u-error-wrap' });
    try {
      var box = DOM.alertBox(errorText(err), 'danger', title || '加载失败');
      if (box) wrap.appendChild(box);
    } catch (e) {
      wrap.appendChild(h('div', { class: 'alert alert-danger', text: errorText(err) }));
    }
    if (typeof onRetry === 'function') {
      wrap.appendChild(h('div', { class: 'u-error-actions' }, refreshBtn(onRetry, '重试')));
    }
    area.appendChild(wrap);
  }

  function fmtDate(v) {
    if (v === null || v === undefined || v === '') return '—';
    var n = Number(v);
    if (!isFinite(n) || n <= 0) return '—';
    if (typeof DOM.fmtDate === 'function') return DOM.fmtDate(n);
    return new Date(n).toLocaleString();
  }

  function fmtNum(v) {
    if (v === null || v === undefined || v === '') return '—';
    var n = Number(v);
    if (!isFinite(n)) return String(v);
    if (typeof DOM.fmtNum === 'function') return DOM.fmtNum(n);
    return String(n);
  }

  function fmtMicro(v) {
    if (v === null || v === undefined || v === '') return '—';
    var n = Number(v);
    if (!isFinite(n)) return '—';
    if (typeof DOM.fmtMicro === 'function') return DOM.fmtMicro(n);
    return '$' + (n / 1000000).toFixed(4);
  }

  function asText(v, fallback) {
    if (v === null || v === undefined || v === '') return fallback || '—';
    return String(v);
  }

  function toList(v) {
    if (Array.isArray(v)) return v.slice();
    if (typeof v === 'string' && v.trim() !== '') {
      return v.split(',').map(function (s) { return s.trim(); })
        .filter(function (s) { return s !== ''; });
    }
    return [];
  }

  function isEnabled(v) {
    return v === true || v === 1 || v === '1' || v === 'true' || v === 'on';
  }

  function scopeVariant(s) {
    var key = String(s || '').toLowerCase();
    if (key === 'infer') return 'info';
    if (key === 'self') return 'primary';
    if (key === 'admin') return 'warning';
    return 'secondary';
  }

  function keyPrefix(p) {
    if (p === null || p === undefined || p === '') return '—';
    var s = String(p);
    return s.indexOf('sk-air-') === 0 ? s : ('sk-air-' + s);
  }

  function countKeys(v) {
    if (Array.isArray(v)) return v.length;
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) {
      return Number(v);
    }
    if (v && typeof v === 'object') {
      if (Array.isArray(v.keys)) return v.keys.length;
      if (typeof v.count === 'number') return v.count;
    }
    return null;
  }

  function roleBadge(role) {
    var key = role ? String(role) : '';
    var label = ROLE_LABELS[key] || (key || '未知');
    var variant = ROLE_VARIANTS[key] || 'secondary';
    var b = DOM.badge(label, variant);
    if (b && key && !b.title) b.title = key;
    return b;
  }

  function kv(label, value) {
    var valNode = isNode(value)
      ? value
      : h('span', { text: asText(value, '—') });
    return h('div', { class: 'u-kv' },
      h('div', { class: 'u-kv-label', text: label }),
      h('div', { class: 'u-kv-value' }, valNode)
    );
  }

  function copyText(text) {
    try {
      var r = DOM.copy(text, '已复制到剪贴板');
      if (r && typeof r.then === 'function') {
        r.catch(function () {
          DOM.toast('复制失败，请手动选择并复制', 'error');
        });
      }
    } catch (e) {
      DOM.toast('复制失败，请手动选择并复制', 'error');
    }
  }

  function metaLine(label, value) {
    var valNode = isNode(value) ? value : h('span', { text: String(value) });
    return h('div', { class: 'u-meta-line' },
      h('span', { class: 'u-meta-label', text: label }),
      h('span', { class: 'u-meta-value' }, valNode)
    );
  }

  /* ---------- 1. profile ---------- */

  function renderProfile(container, ctx) {
    ctx = ctx || {};
    var alive = bindAlive();
    var seq = 0;
    DOM.clear(container);

    var body = h('div', { class: 'u-profile-body' });
    var head = pageHead(
      '个人资料',
      '当前登录会话的账户信息、角色与配额（user.me）',
      refreshBtn(function () { load(true); })
    );
    container.appendChild(h('div', { class: 'u-view' }, head, body));

    async function load(showSpin) {
      if (!alive.alive) return;
      var my = ++seq;
      if (showSpin) showLoading(body, '正在加载个人资料…');
      try {
        var me = await API.callOp('user.me');
        if (!alive.alive || my !== seq) return;
        renderMe(me && typeof me === 'object' ? me : {});
      } catch (err) {
        if (!alive.alive || my !== seq) return;
        showError(body, err, function () { load(true); }, '个人资料加载失败');
      }
    }

    function renderMe(me) {
      DOM.clear(body);
      var email = asText(me.email, '—');
      var role = me.role ? String(me.role) : '';
      var name = (me.name === null || me.name === undefined ||
        String(me.name).trim() === '') ? '—' : String(me.name);
      var enabled = me.enabled;
      var enabledKnown = enabled !== undefined && enabled !== null && enabled !== '';
      var enabledOn = isEnabled(enabled);
      var keysCount = countKeys(me.keys);

      var statusBadge = enabledKnown
        ? (enabledOn ? DOM.badge('启用', 'success') : DOM.badge('停用', 'danger'))
        : DOM.badge('状态未知', 'secondary');

      var card = h('div', { class: 'air-card u-profile-card' },
        h('div', { class: 'u-profile-head' },
          h('div', { class: 'u-avatar', 'aria-hidden': 'true' }, DOM.icon('user', 30)),
          h('div', { class: 'u-profile-id' },
            h('div', { class: 'u-profile-name', text: (name !== '—' ? name : email) }),
            h('div', { class: 'u-profile-email air-mono', text: email }),
            h('div', { class: 'u-profile-badges' }, roleBadge(role), statusBadge)
          )
        ),
        h('div', { class: 'u-session-note' },
          DOM.icon('info', 14),
          h('span', { text: '当前登录会话 — 数据来自用户面 MCP 操作 user.me（只读）' })
        ),
        h('div', { class: 'u-kv-grid' },
          kv('邮箱', h('span', { class: 'air-mono', text: email })),
          kv('角色', h('span', { class: 'u-role-cell' },
            roleBadge(role),
            role ? h('span', { class: 'air-muted u-role-raw air-mono', text: role }) : null
          )),
          kv('名称', name),
          kv('状态', statusBadge),
          kv('创建时间', fmtDate(me.created_ms)),
          kv('配额', fmtMicro(me.quota_micro)),
          kv('API Keys', keysCount === null ? '—' : (fmtNum(keysCount) + ' 个'))
        )
      );

      var quick = h('div', { class: 'u-quick-links' },
        btn('管理 API Keys', { icon: 'key', onClick: function () { go(ctx, '/keys'); } }),
        btn('查看用量', { icon: 'chart', onClick: function () { go(ctx, '/usage'); } }),
        btn('可用模型', { icon: 'layers', onClick: function () { go(ctx, '/models'); } })
      );

      body.appendChild(h('div', { class: 'u-stack' },
        card,
        h('div', { class: 'u-quick-row' }, quick)
      ));
    }

    load(true);
  }

  /* ---------- 2. keys ---------- */

  function normalizeKeyList(res) {
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res.keys)) return res.keys;
    if (res && Array.isArray(res.items)) return res.items;
    if (res && Array.isArray(res.data)) return res.data;
    return [];
  }

  function renderKeys(container, ctx) {
    ctx = ctx || {};
    var alive = bindAlive();
    var seq = 0;
    DOM.clear(container);

    var listArea = h('div', { class: 'u-keys-list' });
    var createBtn = btn('新建 API Key', {
      icon: 'plus',
      className: 'air-btn-primary',
      onClick: function () { openCreate(); }
    });
    var head = pageHead(
      'API Keys',
      '管理用于访问 /v1/* 与用户面 MCP 的密钥（每用户最多 32 个）',
      [refreshBtn(function () { load(true); }), createBtn]
    );
    container.appendChild(h('div', { class: 'u-view' }, head, listArea));

    async function load(showSpin) {
      if (!alive.alive) return;
      var my = ++seq;
      if (showSpin) showLoading(listArea, '正在加载 API Keys…');
      try {
        var res = await API.callOp('user.key.list');
        if (!alive.alive || my !== seq) return;
        renderList(normalizeKeyList(res));
      } catch (err) {
        if (!alive.alive || my !== seq) return;
        showError(listArea, err, function () { load(true); }, 'API Keys 加载失败');
      }
    }

    function renderList(keys) {
      DOM.clear(listArea);
      if (!keys.length) {
        var emptyAction = btn('新建 API Key', {
          icon: 'plus',
          className: 'air-btn-primary',
          onClick: function () { openCreate(); }
        });
        listArea.appendChild(DOM.emptyState({
          icon: 'key',
          title: '还没有 API Key',
          text: '创建密钥后即可用 Bearer sk-air-… 调用推理接口或用户面 MCP。',
          action: emptyAction
        }));
        return;
      }

      var tbody = h('tbody');
      for (var i = 0; i < keys.length; i++) {
        tbody.appendChild(keyRow(keys[i] || {}));
      }
      var table = h('table', { class: 'table air-table align-middle u-key-table' },
        h('thead', {},
          h('tr', {},
            h('th', { scope: 'col', text: '名称' }),
            h('th', { scope: 'col', text: '前缀' }),
            h('th', { scope: 'col', text: 'Scopes' }),
            h('th', { scope: 'col', text: '状态' }),
            h('th', { scope: 'col', text: '创建时间' }),
            h('th', { scope: 'col', text: '过期时间' }),
            h('th', { scope: 'col', class: 'text-end', text: '操作' })
          )
        ),
        tbody
      );
      listArea.appendChild(h('div', { class: 'u-list-meta', text: '共 ' + keys.length + ' 个密钥' }));
      listArea.appendChild(h('div', { class: 'air-card u-table-card' },
        h('div', { class: 'table-responsive' }, table)
      ));
    }

    function keyRow(k) {
      var name = k.name ? String(k.name) : '（未命名）';
      var prefix = keyPrefix(k.prefix);
      var scopes = toList(k.scopes);
      var enabledOn = isEnabled(k.enabled);
      var expRaw = (k.expires_ms === undefined || k.expires_ms === null || k.expires_ms === '')
        ? 0 : Number(k.expires_ms);
      var expired = isFinite(expRaw) && expRaw > 0 && expRaw <= Date.now();

      var scopeCell = scopes.length
        ? h('div', { class: 'u-scope-list' }, scopes.map(function (s) {
          return DOM.badge(String(s), scopeVariant(s));
        }))
        : h('span', { class: 'air-muted', text: '—' });

      var expCell;
      if (!isFinite(expRaw) || expRaw <= 0) {
        expCell = h('span', { class: 'air-muted', text: '永不过期' });
      } else if (expired) {
        expCell = h('span', { class: 'u-expired', title: '已过期' },
          fmtDate(expRaw),
          h('span', { class: 'u-expired-tag', text: '（已过期）' })
        );
      } else {
        expCell = h('span', { class: 'u-expire-ok', text: fmtDate(expRaw) });
      }

      var revokeBtn = btn('吊销', {
        icon: 'trash',
        className: 'btn-outline-danger u-revoke-btn',
        title: '吊销该 API Key',
        onClick: function () { doRevoke(k, revokeBtn); }
      });

      return h('tr', {},
        h('td', {}, h('div', { class: 'u-key-name-text', text: name })),
        h('td', {}, h('code', { class: 'air-mono u-key-prefix', text: prefix })),
        h('td', {}, scopeCell),
        h('td', {}, enabledOn ? DOM.badge('启用', 'success') : DOM.badge('停用', 'danger')),
        h('td', { class: 'u-key-time' }, fmtDate(k.created_ms)),
        h('td', { class: 'u-key-time' }, expCell),
        h('td', { class: 'text-end u-key-actions' }, revokeBtn)
      );
    }

    async function doRevoke(k, btnEl) {
      var label = k && k.name ? String(k.name) : ('#' + (k && k.id));
      var ok = false;
      try {
        ok = await DOM.confirm({
          title: '吊销 API Key',
          message: '确定要吊销「' + label + '」吗？吊销后使用该密钥的请求会立即失败，且无法恢复。',
          confirmText: '吊销',
          cancelText: '取消',
          variant: 'danger'
        });
      } catch (e) {
        ok = false;
      }
      if (!ok || !alive.alive) return;
      var id = k ? k.id : undefined;
      if (id === undefined || id === null || id === '') {
        DOM.toast('该密钥缺少 id，无法吊销', 'error');
        return;
      }
      if (btnEl) btnEl.disabled = true;
      try {
        await API.callOp('user.key.revoke', { id: id });
        if (!alive.alive) return;
        DOM.toast('已吊销 API Key「' + label + '」', 'success');
        await load(false);
      } catch (err) {
        if (btnEl) btnEl.disabled = false;
        if (!alive.alive) return;
        DOM.toast(errorText(err), 'error', '吊销失败');
      }
    }

    function openCreate() {
      var nameField = DOM.field({
        label: '名称',
        name: 'name',
        type: 'text',
        placeholder: '例如：本地开发 / CI',
        required: true,
        hint: '用于区分密钥用途。'
      });
      var inferCb = h('input', {
        type: 'checkbox',
        class: 'form-check-input',
        id: 'u-key-scope-infer'
      });
      inferCb.checked = true;
      var selfCb = h('input', {
        type: 'checkbox',
        class: 'form-check-input',
        id: 'u-key-scope-self'
      });
      selfCb.checked = true;

      var scopesGroup = h('div', { class: 'mb-3 u-form-group' },
        h('label', { class: 'form-label', text: '权限范围（Scopes）' }),
        h('div', { class: 'u-check-row' },
          h('div', { class: 'form-check' },
            inferCb,
            h('label', { class: 'form-check-label', for: 'u-key-scope-infer' },
              h('span', { class: 'air-mono', text: 'infer' }),
              ' 调用推理接口'
            )
          ),
          h('div', { class: 'form-check' },
            selfCb,
            h('label', { class: 'form-check-label', for: 'u-key-scope-self' },
              h('span', { class: 'air-mono', text: 'self' }),
              ' 管理自己的资料与密钥'
            )
          )
        ),
        h('div', {
          class: 'air-hint',
          text: '默认 infer,self；两者都不勾选时不传 scopes，由后端按默认值处理。'
        })
      );

      var daysField = DOM.field({
        label: '有效期（天，可选）',
        name: 'expires_days',
        type: 'number',
        placeholder: '留空或 0 表示永不过期',
        min: 0,
        step: 1,
        hint: '按当前时间换算为 expires_ms 毫秒时间戳；0 或留空则不传。'
      });
      if (daysField && daysField.input) {
        daysField.input.min = '0';
        daysField.input.step = '1';
      }

      var errBox = h('div', { class: 'u-form-error', role: 'alert' });
      var formBody = h('div', { class: 'u-form' },
        errBox,
        nameField.wrap,
        scopesGroup,
        daysField.wrap
      );
      formBody.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && ev.target &&
          String(ev.target.tagName || '').toUpperCase() === 'INPUT') {
          ev.preventDefault();
          submit();
        }
      });

      var busy = false;
      var modalRef = null;
      var closed = false;
      var submitBtn = btn('创建', {
        icon: 'plus',
        className: 'air-btn-primary',
        onClick: function () { submit(); }
      });
      var cancelBtn = btn('取消', {
        onClick: function () { if (modalRef) modalRef.close(); }
      });

      function setSubmitLabel(text) {
        if (!submitBtn) return;
        var span = submitBtn.querySelector('span');
        if (span) span.textContent = text;
        else submitBtn.textContent = text;
      }

      function showErr(msg) {
        DOM.clear(errBox);
        errBox.appendChild(DOM.alertBox(msg, 'danger'));
      }

      function submit() {
        if (busy) return;
        var name = String(nameField.input.value || '').trim();
        if (!name) {
          showErr('请输入密钥名称');
          if (nameField.input.focus) nameField.input.focus();
          return;
        }
        var scopes = [];
        if (inferCb.checked) scopes.push('infer');
        if (selfCb.checked) scopes.push('self');
        var args = { name: name };
        if (scopes.length) args.scopes = scopes;

        var daysRaw = String(daysField.input.value || '').trim();
        if (daysRaw !== '') {
          var days = Number(daysRaw);
          if (!isFinite(days) || days < 0) {
            showErr('有效期天数必须是非负数字');
            return;
          }
          if (days > 0) {
            var exp = Date.now() + Math.round(days * 86400000);
            if (!isFinite(exp)) {
              showErr('有效期数值过大');
              return;
            }
            args.expires_ms = exp;
          }
        }

        busy = true;
        submitBtn.disabled = true;
        submitBtn.classList.add('disabled');
        setSubmitLabel('创建中…');
        DOM.clear(errBox);

        API.callOp('user.key.create', args).then(function (res) {
          busy = false;
          if (closed) {
            // 表单已被用户关闭，但创建已成功：仍展示一次性 secret，避免密钥丢失
            openSecret(res);
            return;
          }
          if (modalRef) modalRef.close();
          openSecret(res);
        }).catch(function (err) {
          busy = false;
          submitBtn.disabled = false;
          submitBtn.classList.remove('disabled');
          setSubmitLabel('创建');
          if (closed) {
            DOM.toast(errorText(err), 'error', '创建失败');
          } else {
            showErr(errorText(err));
          }
        });
      }

      modalRef = DOM.modal({
        title: '新建 API Key',
        body: formBody,
        footer: [cancelBtn, submitBtn],
        size: '',
        onClose: function () {
          closed = true;
        }
      });
    }

    function openSecret(res) {
      var secret = (res && res.secret !== undefined && res.secret !== null)
        ? String(res.secret) : '';
      if (!secret) {
        DOM.toast('创建成功，但响应中未包含 secret 字段', 'warn', '未返回密钥');
        load(false);
        return;
      }

      var modalRef = null;
      var closed = false;
      var secretNode = h('code', { class: 'air-secret u-secret-value', text: secret });
      var copyBtn = btn('复制密钥', {
        icon: 'copy',
        className: 'air-btn-primary',
        onClick: function () { copyText(secret); }
      });
      var closeBtn = btn('我已保存，关闭', {
        icon: 'check',
        onClick: function () { if (modalRef) modalRef.close(); }
      });

      var prefix = res && res.prefix ? keyPrefix(res.prefix) : '';
      var scopes = toList(res && res.scopes);
      var expRaw = (res && res.expires_ms !== undefined && res.expires_ms !== null)
        ? Number(res.expires_ms) : 0;

      var metaRows = [];
      if (prefix) {
        metaRows.push(metaLine('前缀', h('code', { class: 'air-mono', text: prefix })));
      }
      if (scopes.length) {
        metaRows.push(metaLine('Scopes', h('div', { class: 'u-scope-list' },
          scopes.map(function (s) {
            return DOM.badge(String(s), scopeVariant(s));
          })
        )));
      }
      if (isFinite(expRaw) && expRaw > 0) {
        metaRows.push(metaLine('过期时间', fmtDate(expRaw)));
      } else {
        metaRows.push(metaLine('过期时间', '永不过期'));
      }

      var bodyNode = h('div', { class: 'u-secret-modal' },
        DOM.alertBox(
          '密钥只显示这一次，请立即保存。关闭此窗口后将无法再次查看完整密钥。',
          'warning',
          '重要提示'
        ),
        h('div', { class: 'u-secret-box' }, secretNode),
        h('div', { class: 'u-secret-actions' }, copyBtn),
        h('div', { class: 'u-secret-meta' }, metaRows)
      );

      modalRef = DOM.modal({
        title: 'API Key 已创建',
        body: bodyNode,
        footer: [closeBtn],
        size: '',
        onClose: function () {
          if (closed) return;
          closed = true;
          secret = '';
          try { DOM.clear(bodyNode); } catch (e) { /* 已移除 */ }
          load(false);
        }
      });
    }

    load(true);
  }

  /* ---------- 3. models ---------- */

  function normalizeModels(res) {
    var list = res;
    if (!Array.isArray(list)) {
      if (list && Array.isArray(list.models)) list = list.models;
      else if (list && Array.isArray(list.data)) list = list.data;
      else if (list && Array.isArray(list.items)) list = list.items;
      else if (list && typeof list === 'object') list = [list];
      else list = [];
    }
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      var m = null;
      if (typeof item === 'string') {
        m = { name: item };
      } else if (item && typeof item === 'object') {
        var name = item.name !== undefined ? item.name
          : (item.id !== undefined ? item.id
            : (item.model !== undefined ? item.model : ''));
        var available = item.available;
        if (available === undefined) {
          if (item.status !== undefined) available = item.status;
          else if (item.enabled !== undefined) available = item.enabled;
        }
        m = {
          name: (name === null || name === undefined) ? '' : String(name),
          kind: (item.kind !== undefined && item.kind !== null) ? String(item.kind)
            : ((item.type !== undefined && item.type !== null) ? String(item.type) : ''),
          available: available,
          ownedBy: (item.owned_by !== undefined && item.owned_by !== null)
            ? String(item.owned_by)
            : ((item.owner !== undefined && item.owner !== null)
              ? String(item.owner) : '')
        };
      }
      if (m && m.name) out.push(m);
    }
    return out;
  }

  function availMeta(v) {
    if (v === undefined || v === null || v === '') return null;
    if (v === true || v === 1 || v === '1' || v === 'true') {
      return { label: '可用', variant: 'success' };
    }
    if (v === false || v === 0 || v === '0' || v === 'false') {
      return { label: '不可用', variant: 'danger' };
    }
    if (typeof v === 'string') {
      var l = v.toLowerCase();
      if (['ok', 'up', 'ready', 'healthy', 'available', 'online'].indexOf(l) >= 0) {
        return { label: '可用', variant: 'success' };
      }
      if (['down', 'unavailable', 'error', 'offline', 'disabled'].indexOf(l) >= 0) {
        return { label: '不可用', variant: 'danger' };
      }
      return { label: v, variant: 'secondary' };
    }
    return { label: String(v), variant: 'secondary' };
  }

  function renderModels(container, ctx) {
    ctx = ctx || {};
    var alive = bindAlive();
    var seq = 0;
    DOM.clear(container);

    var body = h('div', { class: 'u-models-body' });
    var head = pageHead(
      '可用模型',
      '当前账户可用的推理模型；可直接跳转 Playground 试用',
      refreshBtn(function () { load(true); })
    );
    container.appendChild(h('div', { class: 'u-view' }, head, body));

    async function load(showSpin) {
      if (!alive.alive) return;
      var my = ++seq;
      if (showSpin) showLoading(body, '正在加载可用模型…');
      var fromFallback = false;
      var raw;
      try {
        raw = await API.callOp('user.models');
      } catch (err) {
        if (!alive.alive || my !== seq) return;
        if (!isUnsup(err)) {
          showError(body, err, function () { load(true); }, '可用模型加载失败');
          return;
        }
        fromFallback = true;
        try {
          raw = await API.models();
        } catch (err2) {
          if (!alive.alive || my !== seq) return;
          showError(
            body,
            err2,
            function () { load(true); },
            '可用模型加载失败（user.models UNSUP，回退 /v1/models 也失败）'
          );
          return;
        }
      }
      if (!alive.alive || my !== seq) return;
      renderList(normalizeModels(raw), fromFallback);
    }

    function modelCard(m) {
      var headRight = h('div', { class: 'u-model-title-wrap' },
        h('div', { class: 'u-model-name air-mono', text: m.name, title: m.name })
      );
      var badges = h('div', { class: 'u-model-badges' });
      if (m.kind) {
        badges.appendChild(DOM.badge(String(m.kind), m.kind === 'responses' ? 'primary' : 'info'));
      }
      var av = availMeta(m.available);
      if (av) badges.appendChild(DOM.badge(av.label, av.variant));
      if (badges.childNodes.length) headRight.appendChild(badges);

      var meta = m.ownedBy ? ('归属：' + m.ownedBy) : '';
      var playBtn = btn('在 Playground 使用', {
        icon: 'play',
        className: 'air-btn-primary',
        title: '在 Playground 中使用 ' + m.name,
        onClick: function () {
          go(ctx, '/playground?model=' + encodeURIComponent(m.name));
        }
      });

      return h('div', { class: 'air-card u-model-card' },
        h('div', { class: 'u-model-head' },
          h('div', { class: 'u-model-icon', 'aria-hidden': 'true' }, DOM.icon('layers', 20)),
          headRight
        ),
        meta ? h('div', { class: 'u-model-meta air-muted', text: meta }) : null,
        h('div', { class: 'u-model-actions' }, playBtn)
      );
    }

    function renderList(models, fromFallback) {
      DOM.clear(body);
      if (fromFallback) {
        body.appendChild(DOM.alertBox(
          'user.models 尚未实现（UNSUP），当前展示来自 GET /v1/models 的可用模型',
          'info',
          '已回退数据源'
        ));
      }
      if (!models.length) {
        body.appendChild(DOM.emptyState({
          icon: 'layers',
          title: '暂无可用模型',
          text: fromFallback
            ? '/v1/models 返回了空列表；请管理员先配置模型与绑定。'
            : 'user.models 返回了空列表；请管理员先配置模型与绑定。',
          action: refreshBtn(function () { load(true); })
        }));
        return;
      }
      body.appendChild(h('div', {
        class: 'u-list-meta',
        text: '共 ' + models.length + ' 个模型'
      }));
      var grid = h('div', { class: 'u-model-grid' });
      for (var i = 0; i < models.length; i++) {
        grid.appendChild(modelCard(models[i]));
      }
      body.appendChild(grid);
    }

    load(true);
  }

  /* ---------- 4. usage ---------- */

  function pickField(src, keys) {
    if (!src || typeof src !== 'object') return undefined;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (src[k] !== undefined && src[k] !== null) return src[k];
    }
    return undefined;
  }

  function statCard(label, value, hint, iconName, extraClass) {
    return h('div', {
      class: 'air-stat u-usage-stat' + (extraClass ? ' ' + extraClass : '')
    },
      h('div', { class: 'air-stat-icon', 'aria-hidden': 'true' }, DOM.icon(iconName, 18)),
      h('div', { class: 'air-stat-label', text: label }),
      h('div', { class: 'air-stat-value air-mono', text: value }),
      h('div', { class: 'air-stat-hint', text: hint })
    );
  }

  function renderUsage(container, ctx) {
    ctx = ctx || {};
    var alive = bindAlive();
    var seq = 0;
    var sinceMs = null;
    var activeRange = 'all';
    DOM.clear(container);

    var body = h('div', { class: 'u-usage-body' });
    var customInput = h('input', {
      type: 'datetime-local',
      class: 'form-control form-control-sm u-since-input',
      'aria-label': '自定义起始时间'
    });
    var rangeButtons = {};
    var rangeDefs = [
      { key: '24h', label: '24 小时', ms: 24 * 3600 * 1000 },
      { key: '7d', label: '7 天', ms: 7 * 24 * 3600 * 1000 },
      { key: '30d', label: '30 天', ms: 30 * 24 * 3600 * 1000 },
      { key: 'all', label: '全部', ms: 0 }
    ];
    var rangeGroup = h('div', {
      class: 'btn-group btn-group-sm u-range-group',
      role: 'group',
      'aria-label': '用量时间范围'
    });
    rangeDefs.forEach(function (d) {
      var b = h('button', {
        type: 'button',
        class: 'btn btn-outline-info u-range-btn',
        text: d.label
      });
      b.addEventListener('click', function () {
        activeRange = d.key;
        customInput.value = '';
        sinceMs = d.ms > 0 ? (Date.now() - d.ms) : null;
        updateRangeUi();
        load(true);
      });
      rangeButtons[d.key] = b;
      rangeGroup.appendChild(b);
    });

    var applyCustomBtn = btn('应用', {
      title: '应用自定义起始时间',
      onClick: function () {
        var v = String(customInput.value || '');
        if (!v) {
          activeRange = 'all';
          sinceMs = null;
          updateRangeUi();
          load(true);
          return;
        }
        var t = new Date(v).getTime();
        if (!isFinite(t)) {
          DOM.toast('无效的时间格式', 'warn');
          return;
        }
        activeRange = 'custom';
        sinceMs = t;
        updateRangeUi();
        load(true);
      }
    });

    function updateRangeUi() {
      rangeDefs.forEach(function (d) {
        var b = rangeButtons[d.key];
        if (!b) return;
        var on = activeRange === d.key;
        if (on) b.classList.add('active');
        else b.classList.remove('active');
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    var filters = h('div', { class: 'u-usage-filters' },
      h('div', { class: 'u-filter-item' },
        h('span', { class: 'u-filter-label', text: '时间范围' }),
        rangeGroup
      ),
      h('div', { class: 'u-filter-item u-filter-custom' },
        h('span', { class: 'u-filter-label', text: '自定义起点' }),
        customInput,
        applyCustomBtn
      )
    );
    var head = pageHead(
      '用量',
      '查看当前账户的请求量、token 消耗与成本（user.usage）',
      refreshBtn(function () { load(true); })
    );
    container.appendChild(h('div', { class: 'u-view' },
      head,
      h('div', { class: 'air-card u-usage-filter-card' }, filters),
      body
    ));
    updateRangeUi();

    async function load(showSpin) {
      if (!alive.alive) return;
      var my = ++seq;
      if (showSpin) showLoading(body, '正在加载用量数据…');
      var args = {};
      if (sinceMs !== null && sinceMs !== undefined) args.since_ms = sinceMs;
      try {
        var res = await API.callOp('user.usage', args);
        if (!alive.alive || my !== seq) return;
        renderResult(res, args);
      } catch (err) {
        if (!alive.alive || my !== seq) return;
        if (isUnsup(err)) renderUnsup(args);
        else showError(body, err, function () { load(true); }, '用量加载失败');
      }
    }

    function renderUnsup(args) {
      DOM.clear(body);
      var rangeText = (args && args.since_ms)
        ? ('当前筛选起点：' + fmtDate(args.since_ms) + '（' + args.since_ms + '）')
        : '当前未指定 since_ms（全部时间）';
      body.appendChild(h('div', { class: 'air-card u-unsup-card' },
        DOM.alertBox(
          'user.usage 尚未实现（UNSUP），后端接入后此处会自动展示用量数据',
          'info',
          '功能尚未实现'
        ),
        h('p', { class: 'u-unsup-range air-muted', text: rangeText }),
        h('details', { class: 'u-details' },
          h('summary', { text: '查看操作说明与参数' }),
          h('div', { class: 'u-details-body' },
            h('p', {
              class: 'air-muted',
              text: '操作：user.usage（用户面 MCP，只读，scope=user）'
            }),
            h('p', {
              class: 'air-muted',
              text: '入参：{since_ms?: 整数} —— Unix 毫秒时间戳；省略表示不限制起始时间。'
            }),
            h('p', {
              class: 'air-muted',
              text: '出参：{requests, in_tokens, out_tokens, cost_micro, errors, since_ms}'
            }),
            h('p', {
              class: 'air-muted',
              text: '当前后端执行器为 A_NONE，调用返回 UNSUP；控制台如实展示，不会伪造数据。'
            })
          )
        )
      ));
    }

    function renderResult(res, args) {
      DOM.clear(body);
      var src = (res && typeof res === 'object' && !Array.isArray(res)) ? res : {};
      if (src.usage && typeof src.usage === 'object' && !Array.isArray(src.usage)) {
        src = src.usage;
      }
      var requests = pickField(src, ['requests', 'request_count', 'total_requests']);
      var inTokens = pickField(src, ['in_tokens', 'input_tokens', 'prompt_tokens']);
      var outTokens = pickField(src, ['out_tokens', 'output_tokens', 'completion_tokens']);
      var costMicro = pickField(src, ['cost_micro', 'total_cost_micro', 'cost']);
      var errors = pickField(src, ['errors', 'error_count', 'errors_total']);
      var sinceVal = pickField(src, ['since_ms']);
      var sinceLabel = (sinceVal !== undefined && Number(sinceVal) > 0)
        ? fmtDate(sinceVal)
        : ((args && args.since_ms) ? fmtDate(args.since_ms) : '全部时间');
      var errorClass = (Number(errors) > 0) ? 'u-stat-bad' : '';

      body.appendChild(h('div', { class: 'air-kpi-grid u-usage-grid' },
        statCard('请求数', fmtNum(requests), 'requests', 'activity'),
        statCard('输入 Token', fmtNum(inTokens), 'in_tokens', 'layers'),
        statCard('输出 Token', fmtNum(outTokens), 'out_tokens', 'chat'),
        statCard('成本', fmtMicro(costMicro), 'cost_micro', 'zap'),
        statCard('错误数', fmtNum(errors), 'errors', 'alert', errorClass),
        statCard('统计起点', sinceLabel, 'since_ms', 'clock')
      ));
      body.appendChild(h('details', { class: 'u-details u-raw-details' },
        h('summary', { text: '查看原始响应 JSON' }),
        h('div', { class: 'u-details-body' }, DOM.jsonView(res))
      ));
    }

    load(true);
  }

  /* ---------- 注册视图 ---------- */

  AIR.registerView('profile', {
    title: '个人资料',
    icon: 'user',
    group: '账户',
    nav: true,
    minRole: 'user',
    render: renderProfile
  });

  AIR.registerView('keys', {
    title: 'API Keys',
    icon: 'key',
    group: '账户',
    nav: true,
    minRole: 'user',
    render: renderKeys
  });

  AIR.registerView('models', {
    title: '可用模型',
    icon: 'layers',
    group: '数据面',
    nav: true,
    minRole: 'user',
    render: renderModels
  });

  AIR.registerView('usage', {
    title: '用量',
    icon: 'chart',
    group: '账户',
    nav: true,
    minRole: 'user',
    render: renderUsage
  });
})();
