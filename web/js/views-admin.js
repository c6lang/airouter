/* web/js/views-admin.js — 管理视图（7 个，全部 minRole: admin，组「管理」）
 *
 * 契约：window.AirDOM / window.AirAPI / window.Air（docs/WEB.md §3.2–§3.7）。
 * 边界：不直接 fetch、不保存/记录 secret、不用 innerHTML 拼接口数据、不伪造
 * UNSUP 结果；所有管理动作都走 MCP 操作注册表（AirAPI.callOp）。
 */
(function () {
    'use strict';

    const DOM = window.AirDOM;
    const API = window.AirAPI;
    const Air = window.Air;
    if (!DOM || !API || !Air) {
        if (window.console && typeof window.console.error === 'function') {
            window.console.error('views-admin: 缺少 AirDOM / AirAPI / Air');
        }
        return;
    }

    /* ---- 基础 DOM / 文本工具 ------------------------------------------ */

    function appendOne(parent, child) {
        if (!parent || child === null || child === undefined || child === false) {
            return parent;
        }
        if (Array.isArray(child)) {
            child.forEach(function (c) { append(parent, c); });
            return parent;
        }
        if (typeof Node !== 'undefined' && child instanceof Node) {
            parent.appendChild(child);
            return parent;
        }
        parent.appendChild(document.createTextNode(String(child)));
        return parent;
    }

    function append(parent) {
        if (!parent) return parent;
        for (let i = 1; i < arguments.length; i += 1) {
            appendOne(parent, arguments[i]);
        }
        return parent;
    }

    function h(tag, attrs) {
        const node = DOM.h(tag, attrs || {});
        for (let i = 2; i < arguments.length; i += 1) {
            append(node, arguments[i]);
        }
        return node;
    }

    function clearNode(node) {
        if (!node) return;
        if (typeof DOM.clear === 'function') DOM.clear(node);
        else node.textContent = '';
    }

    function safeStr(v) {
        if (v === null || v === undefined) return '';
        return String(v);
    }

    function inputValue(input) {
        if (!input) return '';
        return safeStr(input.value).trim();
    }

    function fieldValue(f) {
        return f && f.input ? inputValue(f.input) : '';
    }

    function fieldRaw(f) {
        if (!f || !f.input) return '';
        return safeStr(f.input.value);
    }

    function fieldChecked(f) {
        return !!(f && f.input && f.input.checked);
    }

    let idSeq = 0;
    function nextId(prefix) {
        idSeq += 1;
        return (prefix || 'adm') + '-' + idSeq;
    }

    /* 只对按钮自己的静态内容做 busy 替换；恢复时还原克隆节点。 */
    function setBusy(button, busy, busyText) {
        if (!button) return;
        if (busy) {
            if (!button._admOrigNodes) {
                button._admOrigNodes = Array.prototype.map.call(
                    button.childNodes,
                    function (n) { return n.cloneNode(true); }
                );
                button._admPrevDisabled = !!button.disabled;
            }
            button.disabled = true;
            button.setAttribute('aria-busy', 'true');
            button.textContent = busyText || '处理中…';
        } else {
            button.removeAttribute('aria-busy');
            if (button._admOrigNodes) {
                button.disabled = button._admPrevDisabled || false;
                button.textContent = '';
                button._admOrigNodes.forEach(function (n) {
                    button.appendChild(n.cloneNode(true));
                });
                button._admOrigNodes = null;
                button._admPrevDisabled = false;
            }
        }
    }

    function mkBtn(label, opts) {
        opts = opts || {};
        const cls = ['btn', 'btn-sm'];
        if (opts.variant) cls.push('btn-' + opts.variant);
        else cls.push('air-btn-ghost');
        if (opts.className) cls.push(opts.className);
        const attrs = {
            type: opts.type || 'button',
            class: cls.join(' ')
        };
        if (opts.title) attrs.title = opts.title;
        if (opts.ariaLabel) attrs['aria-label'] = opts.ariaLabel;
        if (opts.disabled) attrs.disabled = true;
        const b = DOM.h('button', attrs);
        if (opts.disabled) b.disabled = true;
        if (opts.icon) append(b, DOM.icon(opts.icon, opts.iconSize || 14));
        if (label) append(b, h('span', opts.icon ? { class: 'ms-1' } : null, label));
        if (opts.onClick) b.addEventListener('click', opts.onClick);
        return b;
    }

    function badge(text, variant) {
        try {
            return DOM.badge(text, variant);
        } catch (e) {
            return h('span', { class: 'air-badge' }, text);
        }
    }

    function alertBox(text, variant, title) {
        try {
            return DOM.alertBox(text, variant || 'info', title || '');
        } catch (e) {
            return h('div', { class: 'alert alert-info' }, text);
        }
    }

    function emptyState(spec) {
        try {
            return DOM.emptyState(spec);
        } catch (e) {
            return h('div', { class: 'air-empty' },
                spec && spec.title ? spec.title : '暂无数据');
        }
    }

    function loadingBlock(text) {
        try {
            return DOM.loadingBlock(text || '加载中…');
        } catch (e) {
            return h('div', { class: 'air-muted' }, text || '加载中…');
        }
    }

    function jsonView(value) {
        try {
            return DOM.jsonView(value);
        } catch (e) {
            let raw = '';
            try { raw = JSON.stringify(value, null, 2); }
            catch (err) { raw = String(value); }
            return h('pre', { class: 'air-code' }, raw);
        }
    }

    function copyText(text, okMsg) {
        try {
            const r = DOM.copy(text, okMsg || '已复制');
            if (r && typeof r.catch === 'function') {
                r.catch(function (err) {
                    DOM.toast('复制失败：' + safeStr(err && err.message ? err.message : err), 'error');
                });
            }
        } catch (err) {
            DOM.toast('复制失败：' + safeStr(err && err.message ? err.message : err), 'error');
        }
    }

    function fmtDateSafe(ms) {
        const n = Number(ms);
        if (!ms || !Number.isFinite(n)) return '—';
        try { return DOM.fmtDate(n); }
        catch (e) { return new Date(n).toLocaleString(); }
    }

    function fmtTimeSafe(ms) {
        const n = Number(ms);
        if (!ms || !Number.isFinite(n)) return '—';
        try { return DOM.fmtTime(n); }
        catch (e) { return new Date(n).toISOString(); }
    }

    function fmtMicroSafe(n) {
        const v = Number(n);
        if (!Number.isFinite(v)) return '—';
        try { return DOM.fmtMicro(v); }
        catch (e) { return '$' + (v / 1000000).toFixed(4); }
    }

    function fmtMsSafe(n) {
        const v = Number(n);
        if (!Number.isFinite(v)) return '—';
        try { return DOM.fmtMs(v); }
        catch (e) { return v + ' ms'; }
    }

    /* ---- 错误展示 ------------------------------------------------------ */

    const ERR_FRIENDLY = {
        UNSUP: '后端尚未实现（UNSUP）',
        NOTFOUND: '对象不存在（NOTFOUND）',
        CONFLICT: '操作冲突（CONFLICT）',
        DENIED: '权限不足（DENIED）',
        INVAL: '参数不合法（INVAL）',
        LIMIT: '超出限制（LIMIT）',
        STATE: '状态不可用（STATE）',
        EXPIRED: '已过期（EXPIRED）',
        PARSE: '数据解析失败（PARSE）',
        IO: 'IO 错误（IO）',
        NOMEM: '内存不足（NOMEM）'
    };

    function errCode(err) {
        if (!err || err.code === null || err.code === undefined) return '';
        return String(err.code).toUpperCase();
    }

    function isUnsup(err) {
        if (!err) return false;
        if (errCode(err) === 'UNSUP') return true;
        const msg = safeStr(err.message);
        return /(^|[\s:])UNSUP([:\s]|$)/.test(msg);
    }

    function errText(err) {
        if (!err) return '未知错误';
        const code = errCode(err);
        let msg = err.message !== null && err.message !== undefined
            ? String(err.message)
            : (typeof err === 'string' ? err : '请求失败');
        if (!msg) msg = '请求失败';
        if (code && ERR_FRIENDLY[code]) {
            if (msg === code) return ERR_FRIENDLY[code];
            return ERR_FRIENDLY[code] + '：' + msg;
        }
        if (code) return code + '：' + msg;
        if (err.status) return 'HTTP ' + err.status + '：' + msg;
        return msg;
    }

    function unsupText(err) {
        const raw = err && err.message !== null && err.message !== undefined
            ? String(err.message) : '';
        const base = '该操作后端尚未实现（UNSUP）';
        return raw ? base + '：' + raw : base;
    }

    function unsupCard(err) {
        return alertBox(unsupText(err), 'warning', '未实现（UNSUP）');
    }

    function makeAlertHost() {
        return h('div', { class: 'adm-alert-host' });
    }

    function showAlert(host, text, variant, title) {
        if (!host) return;
        clearNode(host);
        append(host, alertBox(text, variant || 'info', title || ''));
    }

    function callAdmin(op, args) {
        return API.callOp(op, args || {}, { side: 'admin' });
    }

    function isSuperadmin() {
        try {
            return !!(typeof Air.can === 'function' && Air.can('superadmin'));
        } catch (e) {
            return false;
        }
    }

    function navigate(path) {
        if (typeof Air.navigate === 'function') Air.navigate(path);
        else window.location.hash = '#' + path;
    }

    /* ---- 表单 / 模态框 / 页面骨架 ------------------------------------- */

    function field(spec) {
        spec = spec || {};
        const clean = {};
        Object.keys(spec).forEach(function (k) {
            if (spec[k] !== undefined) clean[k] = spec[k];
        });
        const f = DOM.field(clean);
        if (f && f.input) {
            if (spec.type === 'checkbox') {
                f.input.checked = !!spec.value;
            } else if (spec.value !== undefined && spec.value !== null) {
                f.input.value = String(spec.value);
            }
            if (spec.disabled) f.input.disabled = true;
        }
        return f;
    }

    function rawField(label, input, hint) {
        if (!input.id) input.id = nextId('adm-in');
        const wrap = h('div', { class: 'mb-3' },
            h('label', { class: 'form-label', for: input.id }, label),
            input,
            hint ? h('div', { class: 'form-text air-hint' }, hint) : null);
        return { wrap: wrap, input: input };
    }

    function addPasswordToggle(f) {
        if (!f || !f.input) return;
        let visible = false;
        const btn = mkBtn('显示口令', {
            icon: 'eye',
            className: 'mt-2',
            onClick: function () {
                visible = !visible;
                f.input.type = visible ? 'text' : 'password';
                clearNode(btn);
                append(btn, DOM.icon(visible ? 'eyeOff' : 'eye', 14));
                append(btn, h('span', { class: 'ms-1' }, visible ? '隐藏口令' : '显示口令'));
                btn.setAttribute('aria-pressed', visible ? 'true' : 'false');
            }
        });
        btn.setAttribute('aria-pressed', 'false');
        append(f.wrap, btn);
    }

    /* 读整数：空值按 empty 返回（可选字段就不传）；否则校验范围。 */
    function readIntField(f, label, opts) {
        opts = opts || {};
        const raw = fieldValue(f);
        if (raw === '') {
            if (opts.required) return { error: label + '不能为空' };
            return { empty: true };
        }
        const n = Number(raw);
        if (!Number.isFinite(n) || !Number.isInteger(n)) {
            return { error: label + '必须是整数' };
        }
        if (opts.min !== undefined && n < opts.min) {
            return { error: label + '不能小于 ' + opts.min };
        }
        if (opts.max !== undefined && n > opts.max) {
            return { error: label + '不能大于 ' + opts.max };
        }
        return { value: n };
    }

    function openFormModal(cfg) {
        let modalRef = null;
        let submitting = false;
        const errorHost = makeAlertHost();
        const body = h('div', null, errorHost, cfg.body);
        const cancelBtn = mkBtn(cfg.cancelText || '取消', {
            variant: 'secondary',
            onClick: function () { if (modalRef) modalRef.close(); }
        });
        const submitBtn = mkBtn(cfg.submitText || '保存', {
            variant: cfg.variant || 'primary',
            className: 'air-btn-primary',
            onClick: async function () {
                if (submitting) return;
                submitting = true;
                clearNode(errorHost);
                setBusy(submitBtn, true, cfg.busyText || '提交中…');
                try {
                    const ok = await cfg.onSubmit({
                        setError: function (msg) {
                            showAlert(errorHost, msg, 'danger', '无法提交');
                        }
                    });
                    if (ok && modalRef) modalRef.close();
                } catch (err) {
                    showAlert(errorHost, errText(err), 'danger', '操作失败');
                    DOM.toast(errText(err), 'error');
                } finally {
                    submitting = false;
                    setBusy(submitBtn, false);
                }
            }
        });
        const footer = h('div', { class: 'd-flex gap-2 justify-content-end flex-wrap w-100' },
            cancelBtn, submitBtn);
        modalRef = DOM.modal({
            title: cfg.title,
            body: body,
            footer: footer,
            size: cfg.size || '',
            onClose: cfg.onClose
        });
        return {
            modal: modalRef,
            body: body,
            errorHost: errorHost,
            submitBtn: submitBtn,
            cancelBtn: cancelBtn,
            close: function () { if (modalRef) modalRef.close(); }
        };
    }

    async function confirmDialog(opts) {
        try {
            return await DOM.confirm(opts);
        } catch (e) {
            return false;
        }
    }

    function pageHead(title, sub, actions) {
        return h('div', { class: 'air-page-head' },
            h('div', null,
                h('h1', { class: 'air-page-title' }, title),
                sub ? h('p', { class: 'air-page-sub' }, sub) : null),
            actions && actions.length
                ? h('div', { class: 'air-toolbar' }, actions) : null);
    }

    function panel(title, body, actions) {
        return h('section', { class: 'air-panel' },
            h('div', { class: 'air-panel-head' },
                h('h2', { class: 'air-panel-title' }, title),
                actions && actions.length
                    ? h('div', { class: 'air-toolbar' }, actions) : null),
            h('div', { class: 'air-panel-body' }, body));
    }

    function table(headers, rows) {
        return h('div', { class: 'table-responsive' },
            h('table', { class: 'table table-hover align-middle air-table mb-0' },
                h('thead', null,
                    h('tr', null, headers.map(function (label) {
                        return h('th', { scope: 'col' }, label);
                    }))),
                h('tbody', null, rows)));
    }

    function kv(label, valueNode) {
        return h('div', { class: 'adm-kv-row' },
            h('span', { class: 'adm-kv-label' }, label),
            h('span', { class: 'adm-kv-value' }, valueNode));
    }

    /* ---- 1. 用户管理 --------------------------------------------------- */

    function renderUsers(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }

        const st = {
            limit: 20, offset: 0, total: 0, users: [],
            search: '', loading: false, reqSeq: 0
        };

        const alertHost = makeAlertHost();
        const tableHost = h('div', { class: 'adm-table-host' });
        const pagerHost = h('div', { class: 'adm-pager' });

        const searchInput = h('input', {
            type: 'search',
            class: 'form-control form-control-sm air-search',
            placeholder: '搜索当前页（email / 姓名 / 角色）',
            'aria-label': '搜索当前页用户'
        });
        const searchHint = h('div', { class: 'form-text air-hint' },
            '搜索仅过滤当前页；跨页请翻页或调整每页条数。');
        searchInput.addEventListener('input', function () {
            st.search = safeStr(searchInput.value);
            renderTable();
        });

        const refreshBtn = mkBtn('刷新', { icon: 'refresh', onClick: function () { load(); } });
        const newBtn = mkBtn('新建用户', {
            variant: 'primary', className: 'air-btn-primary', icon: 'plus',
            onClick: function () { openCreate(); }
        });

        const root = h('div', { class: 'adm-view' },
            pageHead('用户管理', '管理用户账号、角色、配额与口令', [refreshBtn, newBtn]),
            alertHost,
            panel('用户列表', [
                h('div', { class: 'adm-toolbar-row' },
                    h('div', { class: 'adm-search-wrap' }, searchInput, searchHint)),
                tableHost,
                pagerHost
            ])
        );
        container.appendChild(root);

        function renderLoading() {
            clearNode(tableHost);
            append(tableHost, loadingBlock('加载用户列表…'));
            clearNode(pagerHost);
        }

        function renderPager() {
            clearNode(pagerHost);
            const total = Number(st.total) || 0;
            const start = total === 0 ? 0 : Math.min(st.offset + 1, total);
            const end = Math.min(st.offset + st.users.length, total);
            const info = h('span', { class: 'air-muted adm-pager-info' },
                '共 ' + total + ' 条' + (total > 0
                    ? '，当前第 ' + start + '–' + end + ' 条' : ''));

            const sizeSel = h('select', {
                class: 'form-select form-select-sm adm-page-size',
                'aria-label': '每页条数'
            });
            [20, 50, 100].forEach(function (n) {
                sizeSel.appendChild(h('option', { value: String(n) }, String(n) + ' / 页'));
            });
            sizeSel.value = String(st.limit);
            sizeSel.addEventListener('change', function () {
                st.limit = Number(sizeSel.value) || 20;
                st.offset = 0;
                load();
            });

            const prevBtn = mkBtn('上一页', {
                disabled: st.offset <= 0 || st.loading,
                onClick: function () {
                    if (st.offset <= 0) return;
                    st.offset = Math.max(0, st.offset - st.limit);
                    load();
                }
            });
            const nextBtn = mkBtn('下一页', {
                disabled: (st.offset + st.limit >= total) || st.loading,
                onClick: function () {
                    if (st.offset + st.limit >= total) return;
                    st.offset += st.limit;
                    load();
                }
            });
            append(pagerHost, info,
                h('div', { class: 'adm-pager-ctrl' }, sizeSel, prevBtn, nextBtn));
        }

        function renderTable() {
            if (st.loading && st.users.length === 0) {
                renderLoading();
                return;
            }
            const q = st.search.trim().toLowerCase();
            const list = q ? st.users.filter(function (u) {
                const hay = [
                    u && u.email, u && u.name, u && u.role, u && u.uid
                ].map(function (v) { return safeStr(v).toLowerCase(); }).join(' ');
                return hay.indexOf(q) >= 0;
            }) : st.users;

            clearNode(tableHost);
            if (list.length === 0) {
                append(tableHost, emptyState({
                    icon: st.search ? 'search' : 'users',
                    title: st.search ? '当前页无匹配用户' : '暂无用户',
                    text: st.search
                        ? '搜索只在当前页内过滤，可翻页或清空搜索。'
                        : '点击「新建用户」创建第一个用户。'
                }));
                renderPager();
                return;
            }

            const rows = list.map(function (u) {
                const email = safeStr(u && u.email);
                const role = safeStr(u && u.role);
                const roleVariant = role === 'superadmin' ? 'danger'
                    : (role === 'admin' ? 'primary' : 'secondary');
                const enabled = !!(u && u.enabled);
                const actions = h('div', { class: 'adm-actions' },
                    mkBtn('编辑', { icon: 'edit', onClick: function () { openEdit(u); } }),
                    mkBtn('重置口令', { icon: 'shield', onClick: function () { openReset(u); } }),
                    mkBtn('查看 Key', {
                        icon: 'key',
                        onClick: function () {
                            navigate('/admin/keys?email=' + encodeURIComponent(email));
                        }
                    }),
                    mkBtn('删除', {
                        variant: 'danger', icon: 'trash',
                        onClick: function (ev) {
                            confirmDelete(u, ev && ev.currentTarget);
                        }
                    })
                );
                return h('tr', null,
                    h('td', null, h('span', { class: 'air-mono' }, email || '—')),
                    h('td', null, u && u.name
                        ? safeStr(u.name)
                        : h('span', { class: 'air-muted' }, '—')),
                    h('td', null, role ? badge(role, roleVariant) : '—'),
                    h('td', null, enabled
                        ? badge('启用', 'success') : badge('停用', 'secondary')),
                    h('td', { class: 'air-mono' }, fmtMicroSafe(u && u.quota_micro)),
                    h('td', null,
                        h('span', {
                            class: 'air-mono',
                            title: fmtTimeSafe(u && u.created_ms)
                        }, fmtDateSafe(u && u.created_ms))),
                    h('td', null, actions)
                );
            });
            append(tableHost, table(
                ['Email', '姓名', '角色', '状态', '配额', '创建时间', '操作'],
                rows
            ));
            renderPager();
        }

        async function load() {
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            renderTable();
            try {
                const res = await callAdmin('admin.user.list', {
                    limit: st.limit,
                    offset: st.offset
                });
                if (!alive || seq !== st.reqSeq) return;
                const data = (res && typeof res === 'object') ? res : {};
                const users = Array.isArray(data.users) ? data.users : [];
                const totalNum = Number(data.total);
                st.users = users;
                st.total = (Number.isFinite(totalNum) && totalNum >= 0)
                    ? totalNum : users.length;
                st.loading = false;
                if (users.length === 0 && st.offset > 0) {
                    const newOffset = st.total > 0
                        ? Math.max(0, Math.floor((st.total - 1) / st.limit) * st.limit)
                        : 0;
                    if (newOffset !== st.offset) {
                        st.offset = newOffset;
                        return load();
                    }
                }
                renderTable();
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.loading = false;
                st.users = [];
                st.total = 0;
                if (isUnsup(err)) {
                    showAlert(alertHost, unsupText(err), 'warning', '未实现（UNSUP）');
                } else {
                    showAlert(alertHost, errText(err), 'danger', '加载用户失败');
                }
                DOM.toast('加载用户失败：' + errText(err), 'error');
                renderTable();
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        function openCreate() {
            const fEmail = field({
                label: 'Email', name: 'email', type: 'text',
                placeholder: 'user@example.com', required: true
            });
            const fPwd = field({
                label: '口令', name: 'password', type: 'password',
                required: true, hint: '8..128 字节，不能与 email 相同'
            });
            addPasswordToggle(fPwd);
            const fName = field({
                label: '姓名', name: 'name', type: 'text', placeholder: '可选'
            });
            const roleOpts = [
                { value: 'user', label: 'user' },
                { value: 'admin', label: 'admin' }
            ];
            if (isSuperadmin()) roleOpts.push({ value: 'superadmin', label: 'superadmin' });
            const fRole = field({
                label: '角色', name: 'role', type: 'select',
                value: 'user', options: roleOpts
            });
            const fQuota = field({
                label: '配额（微美元）', name: 'quota_micro', type: 'number',
                value: 0, min: 0, step: 1,
                hint: '1 USD = 1,000,000；默认 0'
            });
            const body = h('div', null,
                h('div', { class: 'air-form-grid' }, fEmail.wrap, fName.wrap),
                fPwd.wrap,
                h('div', { class: 'air-form-grid' }, fRole.wrap, fQuota.wrap)
            );
            openFormModal({
                title: '新建用户',
                size: 'modal-lg',
                body: body,
                submitText: '创建用户',
                onSubmit: async function (ctxm) {
                    const email = fieldValue(fEmail);
                    const password = fieldRaw(fPwd);
                    const name = fieldValue(fName);
                    if (!email) { ctxm.setError('Email 不能为空'); return false; }
                    if (password.length < 8 || password.length > 128) {
                        ctxm.setError('口令长度需为 8..128 字节');
                        return false;
                    }
                    if (password === email) {
                        ctxm.setError('口令不能与 email 相同');
                        return false;
                    }
                    const quota = readIntField(fQuota, '配额', { min: 0, required: true });
                    if (quota.error) { ctxm.setError(quota.error); return false; }
                    const args = {
                        email: email,
                        password: password,
                        role: fieldValue(fRole) || 'user',
                        quota_micro: quota.value
                    };
                    if (name) args.name = name;
                    await callAdmin('admin.user.create', args);
                    if (alive) {
                        DOM.toast('用户已创建：' + email, 'success');
                        load();
                    }
                    return true;
                }
            });
        }

        function openEdit(u) {
            const email = safeStr(u && u.email);
            const fEmail = field({
                label: 'Email（不可修改）', name: 'email', type: 'text',
                value: email, disabled: true
            });
            const fEnabled = field({
                label: '启用账号', name: 'enabled', type: 'checkbox',
                value: !!(u && u.enabled)
            });
            fEnabled.input.checked = !!(u && u.enabled);
            const roleOpts = [
                { value: '', label: '不修改' },
                { value: 'user', label: 'user' },
                { value: 'admin', label: 'admin' }
            ];
            if (isSuperadmin()) roleOpts.push({ value: 'superadmin', label: 'superadmin' });
            const fRole = field({
                label: '角色', name: 'role', type: 'select',
                value: '', options: roleOpts,
                hint: '当前角色：' + (safeStr(u && u.role) || '未知')
                    + '；选择「不修改」保持不变'
            });
            const quotaVal = (u && u.quota_micro !== undefined
                && u.quota_micro !== null) ? u.quota_micro : 0;
            const fQuota = field({
                label: '配额（微美元）', name: 'quota_micro', type: 'number',
                value: quotaVal, min: 0, step: 1,
                hint: '留空表示不修改；1 USD = 1,000,000'
            });
            const fNote = field({
                label: '备注', name: 'note', type: 'text',
                placeholder: '留空不修改', hint: '留空不修改；最多 256 字节'
            });
            const body = h('div', null,
                fEmail.wrap,
                h('div', { class: 'air-form-grid' }, fEnabled.wrap, fRole.wrap),
                h('div', { class: 'air-form-grid' }, fQuota.wrap, fNote.wrap)
            );
            openFormModal({
                title: '编辑用户',
                size: 'modal-lg',
                body: body,
                submitText: '保存修改',
                onSubmit: async function (ctxm) {
                    const args = {
                        email: email,
                        enabled: !!fEnabled.input.checked
                    };
                    const role = fieldValue(fRole);
                    if (role) args.role = role;
                    const quota = readIntField(fQuota, '配额', { min: 0 });
                    if (quota.error) { ctxm.setError(quota.error); return false; }
                    if (!quota.empty) args.quota_micro = quota.value;
                    const note = fieldValue(fNote);
                    if (note.length > 256) {
                        ctxm.setError('备注最多 256 字节');
                        return false;
                    }
                    if (note) args.note = note;
                    await callAdmin('admin.user.update', args);
                    if (alive) {
                        DOM.toast('用户已更新：' + email, 'success');
                        load();
                    }
                    return true;
                }
            });
        }

        function openReset(u) {
            const email = safeStr(u && u.email);
            const fPwd = field({
                label: '新口令', name: 'password', type: 'password',
                required: true, hint: '8..128 字节，不能与 email 相同'
            });
            addPasswordToggle(fPwd);
            const body = h('div', null,
                h('p', { class: 'air-muted' }, '为用户 ' + email + ' 重置登录口令。'),
                fPwd.wrap
            );
            openFormModal({
                title: '重置口令',
                body: body,
                submitText: '重置口令',
                onSubmit: async function (ctxm) {
                    const password = fieldRaw(fPwd);
                    if (password.length < 8 || password.length > 128) {
                        ctxm.setError('口令长度需为 8..128 字节');
                        return false;
                    }
                    if (password === email) {
                        ctxm.setError('口令不能与 email 相同');
                        return false;
                    }
                    await callAdmin('admin.user.reset_password', {
                        email: email,
                        password: password
                    });
                    if (alive) DOM.toast('口令已重置：' + email, 'success');
                    return true;
                }
            });
        }

        async function confirmDelete(u, btnEl) {
            const email = safeStr(u && u.email);
            const ok = await confirmDialog({
                title: '删除用户',
                message: '确定删除用户 ' + email
                    + '？该用户名下所有 API Key 会一并删除/吊销，且不可恢复。',
                confirmText: '删除',
                cancelText: '取消',
                variant: 'danger'
            });
            if (!ok) return;
            setBusy(btnEl, true, '删除中…');
            try {
                await callAdmin('admin.user.delete', { email: email });
                if (!alive) return;
                DOM.toast('用户已删除：' + email, 'success');
                await load();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                showAlert(alertHost, msg, 'danger', '删除用户失败');
                DOM.toast('删除失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        load();
    }

    /* ---- 2. Key 管理 --------------------------------------------------- */

    function renderKeys(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }

        const initialEmail = (ctx && ctx.params && typeof ctx.params.get === 'function')
            ? safeStr(ctx.params.get('email')).trim() : '';
        const st = {
            email: initialEmail, keys: [], users: [],
            loading: false, reqSeq: 0, providersError: ''
        };

        const alertHost = makeAlertHost();
        const usersAlertHost = makeAlertHost();
        const tableHost = h('div', { class: 'adm-table-host' });

        const refreshBtn = mkBtn('刷新', {
            icon: 'refresh',
            onClick: function () {
                if (!st.email) {
                    DOM.toast('请先选择或输入用户邮箱', 'warn');
                    return;
                }
                loadKeys();
            }
        });
        const newBtn = mkBtn('新建 Key', {
            variant: 'primary', className: 'air-btn-primary', icon: 'plus',
            onClick: function () { openCreate(); }
        });

        const emailInput = h('input', {
            type: 'email',
            class: 'form-control air-input-mono',
            placeholder: 'user@example.com',
            'aria-label': '用户邮箱'
        });
        emailInput.value = initialEmail;
        emailInput.addEventListener('keydown', function (ev) {
            if (ev && ev.key === 'Enter') {
                ev.preventDefault();
                query();
            }
        });
        const userSelect = h('select', {
            class: 'form-select', 'aria-label': '选择用户'
        });
        userSelect.appendChild(h('option', { value: '' }, '加载用户列表…'));
        userSelect.addEventListener('change', function () {
            const v = safeStr(userSelect.value).trim();
            if (!v) return;
            emailInput.value = v;
            st.email = v;
            loadKeys();
        });
        const queryBtn = mkBtn('查询', {
            variant: 'primary', className: 'air-btn-primary', icon: 'search',
            onClick: function () { query(); }
        });

        function query() {
            const email = inputValue(emailInput);
            if (!email) {
                DOM.toast('请输入用户邮箱', 'warn');
                return;
            }
            st.email = email;
            loadKeys();
        }

        const root = h('div', { class: 'adm-view' },
            pageHead('Key 管理', '查看、创建与吊销用户的 API Key', [refreshBtn, newBtn]),
            alertHost,
            usersAlertHost,
            panel('选择用户', [
                h('div', { class: 'adm-keys-filter' },
                    h('div', { class: 'adm-keys-user' }, userSelect),
                    h('div', { class: 'adm-keys-email' }, emailInput),
                    queryBtn)
            ]),
            panel('API Key 列表', [tableHost])
        );
        container.appendChild(root);

        function rebuildUserSelect() {
            clearNode(userSelect);
            const placeholder = h('option', { value: '' },
                st.users.length ? '— 选择用户 —' : '用户列表不可用，请手动输入 —');
            userSelect.appendChild(placeholder);
            st.users.forEach(function (u) {
                const email = safeStr(u && u.email);
                if (!email) return;
                const label = email
                    + (u && u.name ? '（' + safeStr(u.name) + '）' : '')
                    + (u && u.role ? ' · ' + safeStr(u.role) : '');
                userSelect.appendChild(h('option', { value: email }, label));
            });
            if (st.email && st.users.some(function (u) {
                return safeStr(u && u.email) === st.email;
            })) {
                userSelect.value = st.email;
            }
        }

        async function loadUsers() {
            try {
                const res = await callAdmin('admin.user.list', { limit: 200, offset: 0 });
                if (!alive) return;
                st.users = (res && Array.isArray(res.users)) ? res.users : [];
                st.providersError = '';
                rebuildUserSelect();
                clearNode(usersAlertHost);
            } catch (err) {
                if (!alive) return;
                st.users = [];
                st.providersError = errText(err);
                rebuildUserSelect();
                showAlert(usersAlertHost,
                    '用户列表加载失败，可手动输入邮箱：' + errText(err),
                    'warning', '用户下拉不可用');
            }
        }

        function renderKeysTable() {
            if (!st.email) {
                clearNode(tableHost);
                append(tableHost, emptyState({
                    icon: 'key',
                    title: '请选择用户',
                    text: '选择用户或输入邮箱后点击「查询」，查看该用户的 API Key。'
                }));
                return;
            }
            if (st.loading && st.keys.length === 0) {
                clearNode(tableHost);
                append(tableHost, loadingBlock('加载 API Key…'));
                return;
            }
            clearNode(tableHost);
            if (st.keys.length === 0) {
                append(tableHost, emptyState({
                    icon: 'key',
                    title: '暂无 API Key',
                    text: '用户 ' + st.email + ' 还没有 API Key，可点击「新建 Key」创建。'
                }));
                return;
            }
            const now = Date.now();
            const rows = st.keys.map(function (k) {
                const kid = Number(k && k.id);
                const name = safeStr(k && k.name);
                const prefix = safeStr(k && k.prefix);
                const scopes = safeStr(k && k.scopes);
                const enabled = !!(k && k.enabled);
                const expires = Number(k && k.expires_ms);
                const expired = Number.isFinite(expires) && expires > 0 && expires <= now;
                const scopeNodes = scopes
                    ? scopes.split(',').map(function (s) {
                        const t = s.trim();
                        return t ? badge(t, 'info') : null;
                    }).filter(Boolean)
                    : [h('span', { class: 'air-muted' }, '—')];
                const statusNodes = [enabled
                    ? badge('启用', 'success') : badge('停用', 'secondary')];
                if (expired) statusNodes.push(badge('已过期', 'warning'));
                return h('tr', null,
                    h('td', null, h('span', { class: 'air-mono' },
                        Number.isFinite(kid) ? String(kid) : '—')),
                    h('td', null, name || h('span', { class: 'air-muted' }, '—')),
                    h('td', null, h('code', { class: 'air-code' }, prefix || '—')),
                    h('td', null, h('div', { class: 'adm-chips' }, scopeNodes)),
                    h('td', null, h('div', { class: 'adm-chips' }, statusNodes)),
                    h('td', null, h('span', {
                        class: 'air-mono', title: fmtTimeSafe(k && k.created_ms)
                    }, fmtDateSafe(k && k.created_ms))),
                    h('td', null, (Number.isFinite(expires) && expires > 0)
                        ? h('span', { class: 'air-mono', title: fmtTimeSafe(expires) },
                            fmtDateSafe(expires))
                        : h('span', { class: 'air-muted' }, '永不过期')),
                    h('td', null, h('div', { class: 'adm-actions' },
                        mkBtn('吊销', {
                            variant: 'danger', icon: 'trash',
                            onClick: function (ev) {
                                revokeKey(k, ev && ev.currentTarget);
                            }
                        })))
                );
            });
            append(tableHost, table(
                ['ID', '名称', '前缀', 'Scopes', '状态', '创建时间', '过期时间', '操作'],
                rows
            ));
        }

        async function loadKeys() {
            const email = st.email;
            if (!email) {
                st.keys = [];
                clearNode(alertHost);
                renderKeysTable();
                return;
            }
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            renderKeysTable();
            try {
                const res = await callAdmin('admin.key.list', { email: email });
                if (!alive || seq !== st.reqSeq) return;
                st.keys = Array.isArray(res) ? res : [];
                st.loading = false;
                renderKeysTable();
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.keys = [];
                st.loading = false;
                if (isUnsup(err)) {
                    showAlert(alertHost, unsupText(err), 'warning', '未实现（UNSUP）');
                } else {
                    showAlert(alertHost, errText(err), 'danger', '加载 Key 失败');
                }
                DOM.toast('加载 Key 失败：' + errText(err), 'error');
                renderKeysTable();
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        async function revokeKey(k, btnEl) {
            const kid = Number(k && k.id);
            if (!Number.isInteger(kid) || kid <= 0) {
                DOM.toast('Key id 不合法，无法吊销', 'error');
                return;
            }
            const name = safeStr(k && k.name) || ('#' + kid);
            const ok = await confirmDialog({
                title: '吊销 API Key',
                message: '确定吊销 Key「' + name + '」（' + safeStr(k && k.prefix)
                    + '）？吊销后不可恢复。',
                confirmText: '吊销',
                cancelText: '取消',
                variant: 'danger'
            });
            if (!ok) return;
            setBusy(btnEl, true, '吊销中…');
            try {
                await callAdmin('admin.key.revoke', { id: kid });
                if (!alive) return;
                DOM.toast('Key 已吊销：' + name, 'success');
                await loadKeys();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                showAlert(alertHost, msg, 'danger', '吊销失败');
                DOM.toast('吊销失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        function openCreate() {
            const fEmail = field({
                label: 'Email', name: 'email', type: 'text',
                value: st.email || '', placeholder: 'user@example.com',
                required: true, hint: '为哪个用户创建 Key'
            });
            const fName = field({
                label: '名称', name: 'name', type: 'text',
                placeholder: '例如：laptop', required: true
            });
            const fInfer = field({
                label: 'scope: infer（推理调用）', name: 'scope_infer',
                type: 'checkbox', value: true
            });
            fInfer.input.checked = true;
            const fSelf = field({
                label: 'scope: self（自助查询/管理自己的 key）', name: 'scope_self',
                type: 'checkbox', value: true
            });
            fSelf.input.checked = true;
            const expiresInput = h('input', {
                type: 'datetime-local', class: 'form-control',
                'aria-label': '过期时间'
            });
            const expiresField = rawField('过期时间（可选）', expiresInput,
                '留空 = 永不过期；按本地时间转换为 Unix 毫秒');

            const body = h('div', null,
                h('div', { class: 'air-form-grid' }, fEmail.wrap, fName.wrap),
                h('div', { class: 'adm-check-row' }, fInfer.wrap, fSelf.wrap),
                expiresField.wrap
            );
            openFormModal({
                title: '新建 API Key',
                size: 'modal-lg',
                body: body,
                submitText: '创建 Key',
                onSubmit: async function (ctxm) {
                    const email = fieldValue(fEmail);
                    const name = fieldValue(fName);
                    if (!email) { ctxm.setError('Email 不能为空'); return false; }
                    if (!name) { ctxm.setError('名称不能为空'); return false; }
                    const scopesArr = [];
                    if (fInfer.input.checked) scopesArr.push('infer');
                    if (fSelf.input.checked) scopesArr.push('self');
                    if (scopesArr.length === 0) {
                        ctxm.setError('至少选择一个 scope（infer / self）');
                        return false;
                    }
                    const args = {
                        email: email,
                        name: name,
                        scopes: scopesArr.join(',')
                    };
                    const expRaw = inputValue(expiresInput);
                    if (expRaw) {
                        const t = new Date(expRaw).getTime();
                        if (!Number.isFinite(t) || t <= 0) {
                            ctxm.setError('过期时间格式不合法');
                            return false;
                        }
                        args.expires_ms = Math.trunc(t);
                    }
                    const created = await callAdmin('admin.key.create', args);
                    if (!alive) return true;
                    if (args.email !== st.email) {
                        st.email = args.email;
                        emailInput.value = args.email;
                    }
                    const secret = created && created.secret !== null
                        && created.secret !== undefined
                        ? String(created.secret) : '';
                    if (!secret) {
                        DOM.toast('Key 已创建，但响应中未包含一次性 secret', 'warn');
                        loadKeys();
                        return true;
                    }
                    window.setTimeout(function () {
                        if (alive) openSecret(created);
                    }, 0);
                    return true;
                }
            });
        }

        function openSecret(result) {
            const secret = safeStr(result && result.secret);
            if (!secret) {
                DOM.toast('Key 已创建，但未返回一次性 secret', 'warn');
                loadKeys();
                return;
            }
            let modalRef = null;
            let closed = false;
            const secretInput = h('input', {
                type: 'text',
                class: 'form-control air-input-mono air-secret adm-secret',
                'aria-label': '一次性 API Key 密钥'
            });
            secretInput.readOnly = true;
            secretInput.value = secret;
            const meta = rawField('API Key（一次性 secret）', secretInput,
                'prefix: ' + (safeStr(result && result.prefix) || '—')
                + ' · scopes: ' + (safeStr(result && result.scopes) || '—'));
            const body = h('div', null,
                alertBox('该密钥只显示一次，关闭后无法再次查看，请立即复制并妥善保存。',
                    'warning', '仅显示一次'),
                meta.wrap,
                h('div', { class: 'd-flex gap-2 flex-wrap' },
                    mkBtn('复制密钥', {
                        variant: 'primary', className: 'air-btn-primary',
                        icon: 'copy',
                        onClick: function () { copyText(secret, '密钥已复制'); }
                    }))
            );
            const closeBtn = mkBtn('我已保存，关闭', {
                variant: 'secondary',
                onClick: function () { if (modalRef) modalRef.close(); }
            });
            const footer = h('div', { class: 'd-flex gap-2 justify-content-end w-100' },
                closeBtn);
            modalRef = DOM.modal({
                title: 'API Key 已创建',
                body: body,
                footer: footer,
                size: 'modal-lg',
                onClose: function () {
                    if (closed) return;
                    closed = true;
                    secretInput.value = '';
                    if (alive) loadKeys();
                }
            });
        }

        renderKeysTable();
        loadUsers();
        if (st.email) loadKeys();
    }

    /* ---- 3. 供应商 ----------------------------------------------------- */

    function renderProviders(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }

        const st = { providers: [], loading: false, reqSeq: 0 };
        const alertHost = makeAlertHost();
        const cardsHost = h('div', { class: 'adm-card-grid' });

        const refreshBtn = mkBtn('刷新', { icon: 'refresh', onClick: function () { load(); } });
        const newBtn = mkBtn('新建供应商', {
            variant: 'primary', className: 'air-btn-primary', icon: 'plus',
            onClick: function () { openProviderModal(null); }
        });

        const root = h('div', { class: 'adm-view' },
            pageHead('供应商', '管理上游供应商、健康状态与成本上限',
                [refreshBtn, newBtn]),
            alertHost,
            panel('供应商列表', [cardsHost])
        );
        container.appendChild(root);

        function healthBadge(healthRaw) {
            const health = Number(healthRaw);
            if (health === 0) return badge('健康', 'success');
            if (health === 1) return badge('熔断', 'danger');
            if (health === 2) return badge('半开', 'warning');
            return badge('未知'
                + (Number.isFinite(health) ? '（' + health + '）' : ''), 'secondary');
        }

        function providerCard(p) {
            const id = safeStr(p && p.id);
            const enabled = !!(p && p.enabled);
            const models = (p && Array.isArray(p.models)) ? p.models : [];
            const modelChips = models.length
                ? h('div', { class: 'adm-chips' }, models.map(function (m) {
                    return h('span', { class: 'air-chip' }, safeStr(m));
                }))
                : h('span', { class: 'air-muted' }, '未绑定模型');
            const cap = Number(p && p.cost_cap_micro);
            const capText = (Number.isFinite(cap) && cap > 0)
                ? fmtMicroSafe(cap) : '不限';
            const probeHost = h('div', { class: 'adm-probe-host' });
            return h('article', { class: 'air-card adm-provider-card' },
                h('div', { class: 'adm-card-head' },
                    h('div', null,
                        h('div', { class: 'adm-card-title air-mono' }, id || '—'),
                        h('div', { class: 'adm-card-sub air-mono' },
                            safeStr(p && p.base_url) || '—')),
                    h('div', { class: 'adm-card-badges' },
                        enabled ? badge('启用', 'success') : badge('停用', 'secondary'),
                        healthBadge(p && p.health))),
                h('div', { class: 'adm-kv' },
                    kv('类型', badge(safeStr(p && p.kind) || '—', 'info')),
                    kv('权重', h('span', { class: 'air-mono' },
                        safeStr(p && p.weight !== undefined ? p.weight : '—'))),
                    kv('优先级', h('span', { class: 'air-mono' },
                        safeStr(p && p.priority !== undefined ? p.priority : '—'))),
                    kv('已用成本', h('span', { class: 'air-mono' },
                        fmtMicroSafe(p && p.cost_used_micro))),
                    kv('成本上限', h('span', { class: 'air-mono' }, capText)),
                    kv('绑定模型', modelChips)),
                probeHost,
                h('div', { class: 'adm-actions adm-card-actions' },
                    mkBtn('编辑', {
                        icon: 'edit',
                        onClick: function () { openProviderModal(p); }
                    }),
                    mkBtn('探测', {
                        icon: 'zap',
                        onClick: function (ev) {
                            probeProvider(p, ev && ev.currentTarget, probeHost);
                        }
                    }),
                    mkBtn('删除', {
                        variant: 'danger', icon: 'trash',
                        onClick: function (ev) {
                            deleteProvider(p, ev && ev.currentTarget);
                        }
                    }))
            );
        }

        function renderList() {
            clearNode(cardsHost);
            if (st.loading && st.providers.length === 0) {
                append(cardsHost, loadingBlock('加载供应商列表…'));
                return;
            }
            if (st.providers.length === 0) {
                append(cardsHost, emptyState({
                    icon: 'server',
                    title: '暂无供应商',
                    text: '点击「新建供应商」添加上游供应商。'
                }));
                return;
            }
            st.providers.forEach(function (p) {
                cardsHost.appendChild(providerCard(p));
            });
        }

        async function load() {
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            renderList();
            try {
                const res = await callAdmin('admin.provider.list', {});
                if (!alive || seq !== st.reqSeq) return;
                st.providers = Array.isArray(res) ? res : [];
                st.loading = false;
                renderList();
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.loading = false;
                st.providers = [];
                if (isUnsup(err)) {
                    showAlert(alertHost, unsupText(err), 'warning', '未实现（UNSUP）');
                } else {
                    showAlert(alertHost, errText(err), 'danger', '加载供应商失败');
                }
                DOM.toast('加载供应商失败：' + errText(err), 'error');
                renderList();
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        async function probeProvider(p, btnEl, host) {
            const id = safeStr(p && p.id);
            clearNode(host);
            setBusy(btnEl, true, '探测中…');
            try {
                const res = await callAdmin('admin.provider.probe', { id: id });
                if (!alive) return;
                const ok = !!(res && res.ok);
                const status = res && res.status !== undefined ? safeStr(res.status) : '—';
                const ms = res && res.ms !== undefined ? fmtMsSafe(res.ms) : '—';
                const detail = (ok ? '探测成功' : '探测失败')
                    + '：HTTP ' + status + '，耗时 ' + ms
                    + (res && res.error ? '，' + safeStr(res.error) : '');
                append(host, alertBox(detail, ok ? 'success' : 'danger', '探测结果'));
                DOM.toast(detail, ok ? 'success' : 'warn');
            } catch (err) {
                if (!alive) return;
                if (isUnsup(err)) {
                    append(host, unsupCard(err));
                    DOM.toast('未实现（UNSUP）：admin.provider.probe 后端尚未实现', 'warn');
                } else {
                    const msg = errText(err);
                    append(host, alertBox('探测失败：' + msg, 'danger', '探测失败'));
                    DOM.toast('探测失败：' + msg, 'error');
                }
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        async function deleteProvider(p, btnEl) {
            const id = safeStr(p && p.id);
            const ok = await confirmDialog({
                title: '删除供应商',
                message: '确定删除供应商「' + id
                    + '」？若仍有模型绑定该供应商，后端会返回 CONFLICT 并拒绝删除。',
                confirmText: '删除',
                cancelText: '取消',
                variant: 'danger'
            });
            if (!ok) return;
            setBusy(btnEl, true, '删除中…');
            try {
                await callAdmin('admin.provider.delete', { id: id });
                if (!alive) return;
                DOM.toast('供应商已删除：' + id, 'success');
                await load();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                if (errCode(err) === 'CONFLICT') {
                    showAlert(alertHost,
                        '无法删除：仍有模型绑定该供应商。服务端消息：'
                        + safeStr(err && err.message ? err.message : msg),
                        'warning', '存在绑定（CONFLICT）');
                } else {
                    showAlert(alertHost, msg, 'danger', '删除供应商失败');
                }
                DOM.toast('删除失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        function openProviderModal(p) {
            const editing = !!p;
            const idVal = editing ? safeStr(p.id) : '';
            const fId = field({
                label: '供应商 ID', name: 'id', type: 'text', value: idVal,
                placeholder: '例如 openai-main', required: true,
                disabled: editing,
                hint: editing ? '编辑时 ID 不可修改'
                    : '只能包含 [a-z0-9._-]，1..64 字符'
            });
            if (editing) fId.input.disabled = true;
            const fUrl = field({
                label: 'Base URL', name: 'base_url', type: 'text',
                value: editing ? safeStr(p.base_url) : '',
                placeholder: 'https://api.openai.com', required: true,
                hint: '必须以 http:// 或 https:// 开头'
            });
            const fKey = field({
                label: editing ? 'API Key（留空保持原值）' : 'API Key',
                name: 'api_key', type: 'password', value: '',
                required: !editing,
                placeholder: editing ? '留空 = 保持原值' : 'sk-...',
                hint: editing ? '留空表示保持现有 API Key 不变'
                    : '仅创建时必填；不会回显'
            });
            addPasswordToggle(fKey);
            const kindVal = (editing && safeStr(p.kind)) ? safeStr(p.kind) : 'openai';
            const kindOpts = [{ value: 'openai', label: 'openai' }];
            if (kindVal !== 'openai') kindOpts.push({ value: kindVal, label: kindVal });
            const fKind = field({
                label: '类型 kind', name: 'kind', type: 'select',
                value: kindVal, options: kindOpts, hint: '默认 openai'
            });
            const fTls = field({
                label: '校验 TLS 证书（tls_verify）', name: 'tls_verify',
                type: 'checkbox', value: true
            });
            fTls.input.checked = true;
            const fPin = field({
                label: '证书指纹 pin_sha256（可选）', name: 'pin_sha256',
                type: 'text', placeholder: '64 位 hex，留空不设置',
                hint: '留空不传；填写时必须 64 个字符'
            });
            const fSni = field({
                label: 'SNI（可选）', name: 'sni', type: 'text',
                placeholder: '留空不设置'
            });
            const fTimeout = field({
                label: '总超时 timeout_ms（可选）', name: 'timeout_ms',
                type: 'number', min: 1000, max: 1800000, step: 1,
                placeholder: '默认 300000',
                hint: '1000..1800000 毫秒；留空不传（新建用后端默认）'
            });
            const fFirst = field({
                label: '首字节超时 first_byte_ms（可选）', name: 'first_byte_ms',
                type: 'number', min: 500, max: 600000, step: 1,
                placeholder: '默认 120000',
                hint: '500..600000 毫秒；留空不传'
            });
            const fMaxConns = field({
                label: '最大连接数 max_conns（可选）', name: 'max_conns',
                type: 'number', min: 1, max: 2048, step: 1,
                placeholder: '默认 128', hint: '1..2048；留空不传'
            });
            const weightVal = editing && p.weight !== undefined
                && p.weight !== null ? p.weight : '';
            const fWeight = field({
                label: '权重 weight（可选）', name: 'weight', type: 'number',
                value: weightVal, min: 1, max: 1000, step: 1,
                placeholder: '默认 100', hint: '1..1000；留空不传'
            });
            const priorityVal = editing && p.priority !== undefined
                && p.priority !== null ? p.priority : '';
            const fPriority = field({
                label: '优先级 priority（可选）', name: 'priority',
                type: 'number', value: priorityVal, min: 0, max: 100, step: 1,
                placeholder: '默认 0', hint: '0..100，大者优先；留空不传'
            });
            const capVal = editing && p.cost_cap_micro !== undefined
                && p.cost_cap_micro !== null ? p.cost_cap_micro : '';
            const fCostCap = field({
                label: '成本上限 cost_cap_micro（可选）', name: 'cost_cap_micro',
                type: 'number', value: capVal, min: 0, step: 1,
                placeholder: '默认 0（不限）',
                hint: '微美元，≥0；0 表示不限；留空不传'
            });
            const enabledDefault = editing ? !!(p && p.enabled) : true;
            const fEnabled = field({
                label: '启用', name: 'enabled', type: 'checkbox',
                value: enabledDefault
            });
            fEnabled.input.checked = enabledDefault;
            const fHeaders = field({
                label: '自定义 Headers（JSON 对象，可选）', name: 'headers',
                type: 'json', rows: 3, placeholder: '{"X-Trace":"1"}',
                hint: '留空不传；必须是 JSON 对象，值均为字符串，最多 64 项'
            });

            const body = h('div', null,
                h('div', { class: 'air-form-grid' }, fId.wrap, fUrl.wrap),
                fKey.wrap,
                h('div', { class: 'air-form-grid' }, fKind.wrap, fSni.wrap),
                h('div', { class: 'air-form-grid' }, fTls.wrap, fEnabled.wrap),
                h('div', { class: 'air-form-grid' }, fPin.wrap, fTimeout.wrap),
                h('div', { class: 'air-form-grid' }, fFirst.wrap, fMaxConns.wrap),
                h('div', { class: 'air-form-grid' }, fWeight.wrap, fPriority.wrap),
                h('div', { class: 'air-form-grid' }, fCostCap.wrap),
                fHeaders.wrap
            );
            openFormModal({
                title: editing ? '编辑供应商' : '新建供应商',
                size: 'modal-lg',
                body: body,
                submitText: editing ? '保存修改' : '创建供应商',
                onSubmit: async function (ctxm) {
                    const id = editing ? idVal : fieldValue(fId);
                    const baseUrl = fieldValue(fUrl);
                    const apiKey = fieldRaw(fKey);
                    if (!id) { ctxm.setError('供应商 ID 不能为空'); return false; }
                    if (!editing && !/^[a-z0-9._-]{1,64}$/.test(id)) {
                        ctxm.setError('供应商 ID 只能包含小写字母、数字、点、下划线、短横线，长度 1..64');
                        return false;
                    }
                    if (!baseUrl) { ctxm.setError('Base URL 不能为空'); return false; }
                    if (!/^https?:\/\/\S+$/.test(baseUrl)) {
                        ctxm.setError('Base URL 必须以 http:// 或 https:// 开头且包含主机');
                        return false;
                    }
                    if (!editing && !apiKey.trim()) {
                        ctxm.setError('新建供应商时 API Key 必填');
                        return false;
                    }
                    const args = {
                        id: id,
                        base_url: baseUrl,
                        api_key: apiKey,
                        kind: fieldValue(fKind) || 'openai',
                        tls_verify: !!fTls.input.checked,
                        enabled: !!fEnabled.input.checked
                    };
                    const pin = fieldValue(fPin);
                    if (pin) {
                        if (pin.length !== 64) {
                            ctxm.setError('pin_sha256 必须是 64 个字符');
                            return false;
                        }
                        args.pin_sha256 = pin;
                    }
                    const sni = fieldValue(fSni);
                    if (sni) args.sni = sni;
                    const nums = [
                        [fTimeout, 'timeout_ms', '总超时', 1000, 1800000],
                        [fFirst, 'first_byte_ms', '首字节超时', 500, 600000],
                        [fMaxConns, 'max_conns', '最大连接数', 1, 2048],
                        [fWeight, 'weight', '权重', 1, 1000],
                        [fPriority, 'priority', '优先级', 0, 100],
                        [fCostCap, 'cost_cap_micro', '成本上限', 0, undefined]
                    ];
                    for (let i = 0; i < nums.length; i += 1) {
                        const item = nums[i];
                        const r = readIntField(item[0], item[2], {
                            min: item[3], max: item[4]
                        });
                        if (r.error) { ctxm.setError(r.error); return false; }
                        if (!r.empty) args[item[1]] = r.value;
                    }
                    const hdrRaw = fieldRaw(fHeaders).trim();
                    if (hdrRaw) {
                        let parsed;
                        try {
                            parsed = JSON.parse(hdrRaw);
                        } catch (e) {
                            ctxm.setError('headers 不是合法 JSON：'
                                + safeStr(e && e.message ? e.message : e));
                            return false;
                        }
                        if (!parsed || typeof parsed !== 'object'
                            || Array.isArray(parsed)) {
                            ctxm.setError('headers 必须是 JSON 对象（不是数组/null）');
                            return false;
                        }
                        const keys = Object.keys(parsed);
                        if (keys.length > 64) {
                            ctxm.setError('headers 最多 64 项');
                            return false;
                        }
                        for (let i = 0; i < keys.length; i += 1) {
                            if (typeof parsed[keys[i]] !== 'string') {
                                ctxm.setError('headers 的值必须是字符串：' + keys[i]);
                                return false;
                            }
                        }
                        if (keys.length > 0) args.headers = parsed;
                    }
                    await callAdmin('admin.provider.upsert', args);
                    if (alive) {
                        DOM.toast(editing
                            ? '供应商已更新：' + id
                            : '供应商已创建：' + id, 'success');
                        load();
                    }
                    return true;
                }
            });
        }

        load();
    }

    /* ---- 4. 模型与绑定 ------------------------------------------------- */

    function renderModels(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }

        const st = {
            models: [], providers: [], loading: false,
            reqSeq: 0, providersError: ''
        };
        const alertHost = makeAlertHost();
        const cardsHost = h('div', { class: 'adm-card-grid' });

        const refreshBtn = mkBtn('刷新', {
            icon: 'refresh',
            onClick: function () { load(); loadProviders(); }
        });
        const newBtn = mkBtn('新建模型', {
            variant: 'primary', className: 'air-btn-primary', icon: 'plus',
            onClick: function () { openModelModal(null); }
        });
        const bindBtn = mkBtn('绑定模型', {
            icon: 'link',
            onClick: function () { openBindModal(null); }
        });

        const root = h('div', { class: 'adm-view' },
            pageHead('模型与绑定', '管理模型定义与模型到供应商的多对多绑定',
                [refreshBtn, bindBtn, newBtn]),
            alertHost,
            panel('模型列表', [cardsHost])
        );
        container.appendChild(root);

        function modelCard(m) {
            const name = safeStr(m && m.name);
            const upstream = safeStr(m && m.upstream);
            const kind = safeStr(m && m.kind) || 'chat';
            const enabled = !!(m && m.enabled);
            const bindings = (m && Array.isArray(m.bindings)) ? m.bindings : [];
            const bindRows = bindings.length
                ? bindings.map(function (b) {
                    const prov = safeStr(b && b.provider);
                    const w = b && b.weight !== undefined ? safeStr(b.weight) : '—';
                    const pr = b && b.priority !== undefined
                        ? safeStr(b.priority) : '—';
                    return h('div', { class: 'adm-bind-row' },
                        h('div', { class: 'adm-bind-main' },
                            h('span', { class: 'air-mono' }, prov || '—'),
                            h('span', { class: 'air-muted' },
                                '权重 ' + w + ' · 优先级 ' + pr)),
                        mkBtn('解绑', {
                            variant: 'danger', icon: 'x',
                            onClick: function (ev) {
                                unbind(m, b, ev && ev.currentTarget);
                            }
                        }));
                })
                : h('div', { class: 'air-muted' }, '暂无绑定');
            return h('article', { class: 'air-card adm-model-card' },
                h('div', { class: 'adm-card-head' },
                    h('div', null,
                        h('div', { class: 'adm-card-title air-mono' }, name || '—'),
                        h('div', { class: 'adm-card-sub' }, '上游：',
                            h('span', { class: 'air-mono' }, upstream || '—'))),
                    h('div', { class: 'adm-card-badges' },
                        badge(kind, kind === 'responses' ? 'info' : 'primary'),
                        enabled ? badge('启用', 'success') : badge('停用', 'secondary'))),
                h('div', { class: 'adm-bind-section' },
                    h('div', { class: 'adm-section-label' },
                        '绑定（' + bindings.length + '）'),
                    h('div', { class: 'adm-bind-list' }, bindRows)),
                h('div', { class: 'adm-actions adm-card-actions' },
                    mkBtn('编辑', {
                        icon: 'edit',
                        onClick: function () { openModelModal(m); }
                    }),
                    mkBtn('绑定供应商', {
                        icon: 'link',
                        onClick: function () { openBindModal(m); }
                    }),
                    mkBtn('删除', {
                        variant: 'danger', icon: 'trash',
                        onClick: function (ev) {
                            deleteModel(m, ev && ev.currentTarget);
                        }
                    }))
            );
        }

        function renderList() {
            clearNode(cardsHost);
            if (st.loading && st.models.length === 0) {
                append(cardsHost, loadingBlock('加载模型列表…'));
                return;
            }
            if (st.models.length === 0) {
                append(cardsHost, emptyState({
                    icon: 'cube',
                    title: '暂无模型',
                    text: '点击「新建模型」定义模型，再绑定到供应商。'
                }));
                return;
            }
            st.models.forEach(function (m) {
                cardsHost.appendChild(modelCard(m));
            });
        }

        async function load() {
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            renderList();
            try {
                const res = await callAdmin('admin.model.list', {});
                if (!alive || seq !== st.reqSeq) return;
                st.models = Array.isArray(res) ? res : [];
                st.loading = false;
                renderList();
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.loading = false;
                st.models = [];
                if (isUnsup(err)) {
                    showAlert(alertHost, unsupText(err), 'warning', '未实现（UNSUP）');
                } else {
                    showAlert(alertHost, errText(err), 'danger', '加载模型失败');
                }
                DOM.toast('加载模型失败：' + errText(err), 'error');
                renderList();
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        async function loadProviders() {
            try {
                const res = await callAdmin('admin.provider.list', {});
                if (!alive) return;
                st.providers = Array.isArray(res) ? res : [];
                st.providersError = '';
            } catch (err) {
                if (!alive) return;
                st.providers = [];
                st.providersError = errText(err);
                DOM.toast('加载供应商列表失败（绑定时可手动输入）：'
                    + errText(err), isUnsup(err) ? 'warn' : 'error');
            }
        }

        function openModelModal(m) {
            const editing = !!m;
            const nameVal = editing ? safeStr(m.name) : '';
            const fName = field({
                label: '模型名 name', name: 'name', type: 'text',
                value: nameVal, placeholder: '例如 gpt-4o', required: true,
                disabled: editing,
                hint: editing ? '编辑时模型名不可修改' : '1..128 字符'
            });
            if (editing) fName.input.disabled = true;
            const fUpstream = field({
                label: '上游模型名 upstream（可选）', name: 'upstream',
                type: 'text', value: editing ? safeStr(m.upstream) : '',
                placeholder: '留空默认与模型名相同',
                hint: '留空不传（新建默认 = name）'
            });
            const kindVal = (editing && safeStr(m.kind)) ? safeStr(m.kind) : 'chat';
            const fKind = field({
                label: '类型 kind', name: 'kind', type: 'select',
                value: kindVal,
                options: [
                    { value: 'chat', label: 'chat' },
                    { value: 'responses', label: 'responses' }
                ],
                hint: '默认 chat'
            });
            const enabledDefault = editing ? !!(m && m.enabled) : true;
            const fEnabled = field({
                label: '启用', name: 'enabled', type: 'checkbox',
                value: enabledDefault
            });
            fEnabled.input.checked = enabledDefault;
            const body = h('div', null,
                fName.wrap,
                fUpstream.wrap,
                h('div', { class: 'air-form-grid' }, fKind.wrap, fEnabled.wrap)
            );
            openFormModal({
                title: editing ? '编辑模型' : '新建模型',
                size: 'modal-lg',
                body: body,
                submitText: editing ? '保存修改' : '创建模型',
                onSubmit: async function (ctxm) {
                    const name = editing ? nameVal : fieldValue(fName);
                    if (!name) { ctxm.setError('模型名不能为空'); return false; }
                    if (!editing && name.length > 128) {
                        ctxm.setError('模型名最多 128 字符');
                        return false;
                    }
                    const args = {
                        name: name,
                        kind: fieldValue(fKind) || 'chat',
                        enabled: !!fEnabled.input.checked
                    };
                    const upstream = fieldValue(fUpstream);
                    if (upstream) args.upstream = upstream;
                    await callAdmin('admin.model.upsert', args);
                    if (alive) {
                        DOM.toast(editing
                            ? '模型已更新：' + name
                            : '模型已创建：' + name, 'success');
                        load();
                    }
                    return true;
                }
            });
        }

        async function deleteModel(m, btnEl) {
            const name = safeStr(m && m.name);
            const ok = await confirmDialog({
                title: '删除模型',
                message: '确定删除模型「' + name
                    + '」？其全部绑定也会一并删除，不可恢复。',
                confirmText: '删除',
                cancelText: '取消',
                variant: 'danger'
            });
            if (!ok) return;
            setBusy(btnEl, true, '删除中…');
            try {
                await callAdmin('admin.model.delete', { name: name });
                if (!alive) return;
                DOM.toast('模型已删除：' + name, 'success');
                await load();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                showAlert(alertHost, msg, 'danger', '删除模型失败');
                DOM.toast('删除失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        function openBindModal(preselectModel) {
            const modelNames = st.models.map(function (m) {
                return safeStr(m && m.name);
            }).filter(Boolean);
            if (modelNames.length === 0) {
                DOM.toast('请先创建模型，再绑定供应商', 'warn');
                return;
            }
            const currentModel = (preselectModel && safeStr(preselectModel.name))
                ? safeStr(preselectModel.name) : modelNames[0];
            const fModel = field({
                label: '模型 model', name: 'model', type: 'select',
                value: currentModel, required: true,
                options: modelNames.map(function (n) {
                    return { value: n, label: n };
                })
            });
            const provIds = st.providers.map(function (p) {
                return safeStr(p && p.id);
            }).filter(Boolean);
            let fProvider;
            if (provIds.length > 0) {
                fProvider = field({
                    label: '供应商 provider', name: 'provider', type: 'select',
                    value: provIds[0], required: true,
                    options: provIds.map(function (id) {
                        return { value: id, label: id };
                    })
                });
            } else {
                fProvider = field({
                    label: '供应商 provider（手动输入）', name: 'provider',
                    type: 'text', placeholder: 'provider id', required: true,
                    hint: st.providersError
                        ? '供应商列表加载失败，请手动输入：' + st.providersError
                        : '暂无可选供应商，请手动输入 provider id'
                });
            }
            const fWeight = field({
                label: '权重 weight', name: 'weight', type: 'number',
                value: 100, min: 1, max: 1000, step: 1, required: true,
                hint: '1..1000，默认 100'
            });
            const fPriority = field({
                label: '优先级 priority', name: 'priority', type: 'number',
                value: 0, min: 0, max: 100, step: 1, required: true,
                hint: '0..100，大者优先，默认 0'
            });
            const body = h('div', null,
                h('div', { class: 'air-form-grid' }, fModel.wrap, fProvider.wrap),
                h('div', { class: 'air-form-grid' }, fWeight.wrap, fPriority.wrap)
            );
            openFormModal({
                title: '绑定模型到供应商',
                body: body,
                submitText: '绑定',
                onSubmit: async function (ctxm) {
                    const model = fieldValue(fModel);
                    const provider = fieldValue(fProvider);
                    if (!model) { ctxm.setError('请选择模型'); return false; }
                    if (!provider) {
                        ctxm.setError('请选择或输入供应商');
                        return false;
                    }
                    const w = readIntField(fWeight, '权重', {
                        min: 1, max: 1000, required: true
                    });
                    if (w.error) { ctxm.setError(w.error); return false; }
                    const pr = readIntField(fPriority, '优先级', {
                        min: 0, max: 100, required: true
                    });
                    if (pr.error) { ctxm.setError(pr.error); return false; }
                    await callAdmin('admin.bind', {
                        model: model,
                        provider: provider,
                        weight: w.value,
                        priority: pr.value
                    });
                    if (alive) {
                        DOM.toast('已绑定：' + model + ' → ' + provider, 'success');
                        /* 后端 bind 返回的 bindings 可能为空数组，以刷新后的
                         * admin.model.list 为准。 */
                        load();
                    }
                    return true;
                }
            });
        }

        async function unbind(m, b, btnEl) {
            const model = safeStr(m && m.name);
            const provider = safeStr(b && b.provider);
            const ok = await confirmDialog({
                title: '解绑模型与供应商',
                message: '确定解绑模型「' + model + '」与供应商「'
                    + provider + '」？',
                confirmText: '解绑',
                cancelText: '取消',
                variant: 'danger'
            });
            if (!ok) return;
            setBusy(btnEl, true, '解绑中…');
            try {
                await callAdmin('admin.unbind', {
                    model: model, provider: provider
                });
                if (!alive) return;
                DOM.toast('已解绑：' + model + ' / ' + provider, 'success');
                await load();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                showAlert(alertHost, msg, 'danger', '解绑失败');
                DOM.toast('解绑失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(btnEl, false);
            }
        }

        load();
        loadProviders();
    }

    /* ---- 5. 限额与配额 ------------------------------------------------- */

    const LIMIT_SPECS = [
        {
            key: 'per_user_rps', label: '每用户 RPS（per_user_rps）',
            min: 0, max: 100000,
            hint: '0..100000，每用户每秒请求数上限'
        },
        {
            key: 'global_rps', label: '全局 RPS（global_rps）',
            min: 0, max: 1000000,
            hint: '0..1000000，全节点每秒请求数上限'
        },
        {
            key: 'per_user_inflight', label: '每用户在飞并发（per_user_inflight）',
            min: 1, max: 4096,
            hint: '1..4096，每用户并发在飞请求上限'
        },
        {
            key: 'user_quota_micro', label: '用户配额（user_quota_micro）',
            min: 0, max: undefined,
            hint: '≥0，单位微美元（1 USD = 1,000,000）'
        },
        {
            key: 'max_request_bytes', label: '最大请求体（max_request_bytes）',
            min: 1024, max: 268435456,
            hint: '1024..268435456 字节（1 KiB..256 MiB）'
        },
        {
            key: 'max_attempts', label: '最大尝试次数（max_attempts）',
            min: 1, max: 8,
            hint: '1..8，上游重试/尝试上限'
        }
    ];

    function renderLimits(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }
        const canEdit = isSuperadmin();
        const st = { limits: null, loading: false, reqSeq: 0 };
        let formState = null;

        const alertHost = makeAlertHost();
        const formHost = h('div');
        const refreshBtn = mkBtn('刷新', { icon: 'refresh', onClick: function () { load(); } });

        const root = h('div', { class: 'adm-view' },
            pageHead('限额与配额', '限流、并发、请求体与重试上限', [refreshBtn]),
            alertHost,
            panel('当前限额', [formHost])
        );
        container.appendChild(root);

        function renderForm(limits) {
            clearNode(formHost);
            const fields = {};
            const nodes = LIMIT_SPECS.map(function (sp) {
                const f = field({
                    label: sp.label,
                    name: sp.key,
                    type: 'number',
                    value: limits ? limits[sp.key] : '',
                    min: sp.min,
                    max: sp.max,
                    step: 1,
                    hint: sp.hint,
                    disabled: !canEdit
                });
                if (!canEdit) f.input.disabled = true;
                fields[sp.key] = f;
                return f.wrap;
            });
            const formAlertHost = makeAlertHost();
            const saveBtn = mkBtn('保存限额', {
                variant: 'primary', className: 'air-btn-primary', icon: 'check',
                disabled: !canEdit,
                onClick: function () { save(); }
            });
            formState = {
                fields: fields,
                formAlertHost: formAlertHost,
                saveBtn: saveBtn,
                orig: limits || {}
            };
            const notice = canEdit
                ? null
                : alertBox('仅超级管理员可修改限额；当前为只读视图。',
                    'warning', '只读');
            append(formHost,
                notice,
                formAlertHost,
                h('div', { class: 'air-form-grid' }, nodes),
                h('div', { class: 'air-form-actions' }, saveBtn));
        }

        async function save() {
            if (!canEdit || !formState) return;
            const saveBtn = formState.saveBtn;
            const formAlertHost = formState.formAlertHost;
            clearNode(formAlertHost);
            const args = {};
            for (let i = 0; i < LIMIT_SPECS.length; i += 1) {
                const sp = LIMIT_SPECS[i];
                const r = readIntField(formState.fields[sp.key], sp.label, {
                    min: sp.min, max: sp.max, required: true
                });
                if (r.error) {
                    showAlert(formAlertHost, r.error, 'danger', '无法保存');
                    DOM.toast(r.error, 'error');
                    return;
                }
                const old = Number(formState.orig[sp.key]);
                if (!Number.isFinite(old) || old !== r.value) {
                    args[sp.key] = r.value;
                }
            }
            if (Object.keys(args).length === 0) {
                DOM.toast('没有需要保存的变更', 'info');
                return;
            }
            setBusy(saveBtn, true, '保存中…');
            try {
                await callAdmin('admin.limits.set', args);
                if (!alive) return;
                DOM.toast('限额已保存', 'success');
                await load();
            } catch (err) {
                if (!alive) return;
                const msg = errText(err);
                showAlert(formAlertHost, msg, 'danger', '保存限额失败');
                DOM.toast('保存限额失败：' + msg, 'error');
            } finally {
                if (alive) setBusy(saveBtn, false);
            }
        }

        async function load() {
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            if (!st.limits) {
                clearNode(formHost);
                append(formHost, loadingBlock('加载限额…'));
            }
            try {
                const res = await callAdmin('admin.limits.get', {});
                if (!alive || seq !== st.reqSeq) return;
                const lim = (res && res.limits && typeof res.limits === 'object')
                    ? res.limits : null;
                if (!lim) throw new Error('响应缺少 limits 字段');
                st.limits = lim;
                st.loading = false;
                renderForm(lim);
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.loading = false;
                clearNode(formHost);
                if (isUnsup(err)) {
                    append(formHost, unsupCard(err));
                } else {
                    append(formHost, emptyState({
                        icon: 'shield',
                        title: '无法加载限额',
                        text: errText(err)
                    }));
                    showAlert(alertHost, errText(err), 'danger', '加载限额失败');
                }
                DOM.toast('加载限额失败：' + errText(err), 'error');
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        load();
    }

    /* ---- 6. 审计日志 --------------------------------------------------- */

    function renderAudit(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }
        const st = {
            limit: 100, entries: [], search: '',
            loading: false, reqSeq: 0
        };
        const alertHost = makeAlertHost();
        const tableHost = h('div', { class: 'adm-table-host' });
        const refreshBtn = mkBtn('刷新', { icon: 'refresh', onClick: function () { load(); } });

        const limitSel = h('select', {
            class: 'form-select form-select-sm adm-limit-select',
            'aria-label': '审计条数'
        });
        [50, 100, 200, 500].forEach(function (n) {
            limitSel.appendChild(h('option', { value: String(n) },
                '最近 ' + n + ' 条'));
        });
        limitSel.value = String(st.limit);
        limitSel.addEventListener('change', function () {
            st.limit = Number(limitSel.value) || 100;
            load();
        });

        const searchInput = h('input', {
            type: 'search',
            class: 'form-control form-control-sm air-search',
            placeholder: '搜索已加载记录（操作者 / 动作 / 目标 / 详情）',
            'aria-label': '搜索审计日志'
        });
        searchInput.addEventListener('input', function () {
            st.search = safeStr(searchInput.value);
            renderTable();
        });

        const root = h('div', { class: 'adm-view' },
            pageHead('审计日志', '写操作审计（新记录在前）', [refreshBtn]),
            alertHost,
            panel('审计记录', [
                h('div', { class: 'adm-toolbar-row' },
                    h('div', { class: 'adm-search-wrap' }, searchInput),
                    h('div', { class: 'adm-filter-right' }, limitSel)),
                tableHost
            ])
        );
        container.appendChild(root);

        function openDetail(e) {
            const detail = safeStr(e && e.detail);
            let content;
            try {
                const parsed = JSON.parse(detail);
                content = jsonView(parsed);
            } catch (err) {
                content = h('pre', { class: 'air-code adm-detail-pre' }, detail);
            }
            const body = h('div', null,
                h('div', { class: 'adm-detail-meta' },
                    kv('时间', h('span', { class: 'air-mono' },
                        fmtDateSafe(e && e.ts) + '（' + fmtTimeSafe(e && e.ts) + '）')),
                    kv('操作者', h('span', { class: 'air-mono' },
                        safeStr(e && e.actor) || '—')),
                    kv('动作', h('span', { class: 'air-mono' },
                        safeStr(e && e.action) || '—')),
                    kv('目标', h('span', { class: 'air-mono' },
                        safeStr(e && e.target) || '—'))),
                h('div', { class: 'adm-detail-body' }, content)
            );
            let modalRef = null;
            const copyBtn = mkBtn('复制详情', {
                icon: 'copy',
                onClick: function () { copyText(detail, '详情已复制'); }
            });
            const closeBtn = mkBtn('关闭', {
                variant: 'secondary',
                onClick: function () { if (modalRef) modalRef.close(); }
            });
            const footer = h('div', { class: 'd-flex gap-2 justify-content-end w-100' },
                copyBtn, closeBtn);
            modalRef = DOM.modal({
                title: '审计详情',
                body: body,
                footer: footer,
                size: 'modal-lg'
            });
        }

        function renderTable() {
            if (st.loading && st.entries.length === 0) {
                clearNode(tableHost);
                append(tableHost, loadingBlock('加载审计日志…'));
                return;
            }
            const q = st.search.trim().toLowerCase();
            const list = q ? st.entries.filter(function (e) {
                const hay = [
                    e && e.ts, e && e.actor, e && e.action,
                    e && e.target, e && e.detail
                ].map(function (v) { return safeStr(v).toLowerCase(); }).join(' ');
                return hay.indexOf(q) >= 0;
            }) : st.entries;
            clearNode(tableHost);
            if (st.entries.length === 0) {
                append(tableHost, emptyState({
                    icon: 'logs',
                    title: '暂无审计记录',
                    text: '执行写操作后，审计日志会显示在这里。'
                }));
                return;
            }
            if (list.length === 0) {
                append(tableHost, emptyState({
                    icon: 'search',
                    title: '当前批次无匹配记录',
                    text: '搜索只过滤已加载的记录；可调整条数或刷新。'
                }));
                return;
            }
            const rows = list.map(function (e) {
                const detail = safeStr(e && e.detail);
                let summary = '—';
                if (detail) {
                    const flat = detail.replace(/\s+/g, ' ');
                    summary = flat.length > 80 ? flat.slice(0, 80) + '…' : flat;
                }
                const detailCell = detail
                    ? h('button', {
                        type: 'button',
                        class: 'btn btn-link btn-sm p-0 air-mono adm-detail-link',
                        title: '查看完整详情'
                    }, summary)
                    : h('span', { class: 'air-muted' }, '—');
                if (detail) {
                    detailCell.addEventListener('click', function () {
                        openDetail(e);
                    });
                }
                return h('tr', null,
                    h('td', null, h('span', {
                        class: 'air-mono', title: fmtTimeSafe(e && e.ts)
                    }, fmtDateSafe(e && e.ts))),
                    h('td', null, h('span', { class: 'air-mono' },
                        safeStr(e && e.actor) || '—')),
                    h('td', null, h('span', { class: 'air-mono' },
                        safeStr(e && e.action) || '—')),
                    h('td', null, h('span', { class: 'air-mono' },
                        safeStr(e && e.target) || '—')),
                    h('td', null, detailCell)
                );
            });
            append(tableHost, table(
                ['时间', '操作者', '动作', '目标', '详情'],
                rows
            ));
        }

        async function load() {
            const seq = ++st.reqSeq;
            st.loading = true;
            clearNode(alertHost);
            setBusy(refreshBtn, true, '加载中…');
            renderTable();
            try {
                const res = await callAdmin('admin.audit.list', { limit: st.limit });
                if (!alive || seq !== st.reqSeq) return;
                st.entries = Array.isArray(res) ? res : [];
                st.loading = false;
                renderTable();
            } catch (err) {
                if (!alive || seq !== st.reqSeq) return;
                st.loading = false;
                st.entries = [];
                if (isUnsup(err)) {
                    showAlert(alertHost, unsupText(err), 'warning', '未实现（UNSUP）');
                } else {
                    showAlert(alertHost, errText(err), 'danger', '加载审计日志失败');
                }
                DOM.toast('加载审计日志失败：' + errText(err), 'error');
                renderTable();
            } finally {
                if (seq === st.reqSeq) {
                    st.loading = false;
                    setBusy(refreshBtn, false);
                }
            }
        }

        load();
    }

    /* ---- 7. 观测与状态 ------------------------------------------------- */

    function renderObservability(container, ctx) {
        clearNode(container);
        let alive = true;
        if (typeof Air.onLeave === 'function') {
            Air.onLeave(function () { alive = false; });
        }
        const canReload = isSuperadmin();

        const versionHost = h('div');
        const versionBtn = mkBtn('刷新', {
            icon: 'refresh',
            onClick: function () { loadVersion(); }
        });
        const reloadHost = h('div', { class: 'adm-probe-host' });
        const reloadBtn = mkBtn('重载 State 快照', {
            variant: 'danger', icon: 'refresh',
            disabled: !canReload,
            onClick: function () { doReload(); }
        });
        const statsHost = h('div');
        const statsBtn = mkBtn('刷新', {
            icon: 'refresh',
            onClick: function () { loadStats(); }
        });
        const usageHost = h('div');
        const usageEmail = h('input', {
            type: 'email',
            class: 'form-control form-control-sm air-input-mono',
            placeholder: 'email（可选）',
            'aria-label': '用量邮箱过滤'
        });
        const usageLimit = h('input', {
            type: 'number',
            class: 'form-control form-control-sm adm-num-input',
            min: 1, max: 200, step: 1,
            'aria-label': '用量条数'
        });
        usageLimit.value = '50';
        const usageBtn = mkBtn('查询', {
            variant: 'primary', className: 'air-btn-primary', icon: 'search',
            onClick: function () { loadUsage(); }
        });
        const clusterHost = h('div');
        const clusterBtn = mkBtn('刷新', {
            icon: 'refresh',
            onClick: function () { loadCluster(); }
        });
        const refreshAllBtn = mkBtn('全部刷新', {
            variant: 'primary', className: 'air-btn-primary', icon: 'refresh',
            onClick: function () { refreshAll(); }
        });

        const reloadNotice = canReload
            ? h('p', { class: 'air-muted' },
                '从 Store 重新加载当前 State 快照（admin.state.reload）。')
            : alertBox('仅超级管理员可重载 State 快照；当前角色不可操作。',
                'info', '只读');

        const root = h('div', { class: 'adm-view' },
            pageHead('观测与状态',
                'State 版本、节点统计、用量与集群视图（UNSUP 会明确标注）',
                [refreshAllBtn]),
            h('div', { class: 'adm-obs-grid' },
                panel('State 快照版本', [versionHost], [versionBtn]),
                panel('重载 State 快照', [
                    reloadNotice,
                    h('div', { class: 'adm-actions mt-2' }, reloadBtn),
                    reloadHost
                ]),
                panel('节点运行统计（admin.stats）', [statsHost], [statsBtn]),
                panel('用量明细（admin.usage.list）', [
                    h('div', { class: 'adm-toolbar-row' },
                        h('div', { class: 'adm-usage-filters' },
                            usageEmail, usageLimit, usageBtn)),
                    usageHost
                ]),
                panel('集群节点（admin.cluster.nodes）', [clusterHost],
                    [clusterBtn])
            )
        );
        container.appendChild(root);

        async function loadVersion() {
            clearNode(versionHost);
            append(versionHost, loadingBlock('读取 State 版本…'));
            setBusy(versionBtn, true, '加载中…');
            try {
                const res = await callAdmin('admin.state.version', {});
                if (!alive) return;
                clearNode(versionHost);
                const version = res && res.version !== undefined
                    ? safeStr(res.version) : '—';
                const updated = res && res.updated_ms !== undefined
                    ? res.updated_ms : 0;
                append(versionHost, h('div', { class: 'adm-kv' },
                    kv('版本 version', h('span', { class: 'air-mono' }, version)),
                    kv('更新时间 updated_ms', h('span', {
                        class: 'air-mono', title: fmtTimeSafe(updated)
                    }, fmtDateSafe(updated)))));
            } catch (err) {
                if (!alive) return;
                clearNode(versionHost);
                if (isUnsup(err)) append(versionHost, unsupCard(err));
                else {
                    append(versionHost, alertBox('读取 State 版本失败：'
                        + errText(err), 'danger', '加载失败'));
                }
                DOM.toast('读取 State 版本失败：' + errText(err), 'error');
            } finally {
                if (alive) setBusy(versionBtn, false);
            }
        }

        async function doReload() {
            if (!canReload) return;
            clearNode(reloadHost);
            setBusy(reloadBtn, true, '重载中…');
            try {
                const res = await callAdmin('admin.state.reload', {});
                if (!alive) return;
                const version = res && res.version !== undefined
                    ? safeStr(res.version) : '—';
                const reloaded = res && res.reloaded !== undefined
                    ? (res.reloaded ? 'true' : 'false') : '—';
                append(reloadHost, alertBox(
                    'State 重载成功：version=' + version
                    + '，reloaded=' + reloaded,
                    'success', '重载成功'));
                DOM.toast('State 重载成功（version ' + version + '）', 'success');
                loadVersion();
            } catch (err) {
                if (!alive) return;
                if (isUnsup(err)) {
                    append(reloadHost, unsupCard(err));
                    DOM.toast('未实现（UNSUP）：admin.state.reload 后端尚未实现', 'warn');
                } else {
                    append(reloadHost, alertBox('State 重载失败：'
                        + errText(err), 'danger', '重载失败'));
                    DOM.toast('State 重载失败：' + errText(err), 'error');
                }
            } finally {
                if (alive) setBusy(reloadBtn, false);
            }
        }

        async function loadStats() {
            clearNode(statsHost);
            append(statsHost, loadingBlock('加载统计…'));
            setBusy(statsBtn, true, '加载中…');
            try {
                const res = await callAdmin('admin.stats', {});
                if (!alive) return;
                clearNode(statsHost);
                append(statsHost, jsonView(res));
            } catch (err) {
                if (!alive) return;
                clearNode(statsHost);
                if (isUnsup(err)) append(statsHost, unsupCard(err));
                else {
                    append(statsHost, alertBox('加载统计失败：' + errText(err),
                        'danger', '加载失败'));
                }
                DOM.toast('加载统计失败：' + errText(err), 'error');
            } finally {
                if (alive) setBusy(statsBtn, false);
            }
        }

        async function loadUsage() {
            const email = inputValue(usageEmail);
            const limitRaw = inputValue(usageLimit);
            let limit = 50;
            if (limitRaw !== '') {
                const n = Number(limitRaw);
                if (!Number.isFinite(n) || !Number.isInteger(n)
                    || n < 1 || n > 200) {
                    clearNode(usageHost);
                    append(usageHost, alertBox('limit 需为 1..200 的整数',
                        'warning', '参数不合法'));
                    return;
                }
                limit = n;
            }
            const args = { limit: limit };
            if (email) args.email = email;
            clearNode(usageHost);
            append(usageHost, loadingBlock('加载用量明细…'));
            setBusy(usageBtn, true, '加载中…');
            try {
                const res = await callAdmin('admin.usage.list', args);
                if (!alive) return;
                clearNode(usageHost);
                if (Array.isArray(res)) {
                    if (res.length === 0) {
                        append(usageHost, emptyState({
                            icon: 'chart',
                            title: '暂无用量明细',
                            text: '当前条件下没有用量记录。'
                        }));
                    } else {
                        const rows = res.map(function (u) {
                            const row = (u && typeof u === 'object') ? u : {};
                            return h('tr', null,
                                h('td', null, h('span', { class: 'air-mono' },
                                    safeStr(row.email) || '—')),
                                h('td', null, safeStr(row.model) || '—'),
                                h('td', null, safeStr(row.provider) || '—'),
                                h('td', { class: 'air-mono' },
                                    safeStr(row.requests !== undefined
                                        ? row.requests : '—')),
                                h('td', { class: 'air-mono' },
                                    safeStr(row.in_tokens !== undefined
                                        ? row.in_tokens : '—')),
                                h('td', { class: 'air-mono' },
                                    safeStr(row.out_tokens !== undefined
                                        ? row.out_tokens : '—')),
                                h('td', { class: 'air-mono' },
                                    fmtMicroSafe(row.cost_micro)),
                                h('td', { class: 'air-mono' },
                                    safeStr(row.errors !== undefined
                                        ? row.errors : '—')),
                                h('td', null, h('span', {
                                    class: 'air-mono',
                                    title: fmtTimeSafe(row.since_ms)
                                }, fmtDateSafe(row.since_ms))));
                        });
                        append(usageHost, table([
                            'Email', '模型', '供应商', '请求数',
                            '输入 Tokens', '输出 Tokens', '成本',
                            '错误数', '统计起点'
                        ], rows));
                    }
                } else {
                    append(usageHost, jsonView(res));
                }
            } catch (err) {
                if (!alive) return;
                clearNode(usageHost);
                if (isUnsup(err)) append(usageHost, unsupCard(err));
                else {
                    append(usageHost, alertBox('加载用量明细失败：'
                        + errText(err), 'danger', '加载失败'));
                }
                DOM.toast('加载用量明细失败：' + errText(err), 'error');
            } finally {
                if (alive) setBusy(usageBtn, false);
            }
        }

        async function loadCluster() {
            clearNode(clusterHost);
            append(clusterHost, loadingBlock('加载集群节点…'));
            setBusy(clusterBtn, true, '加载中…');
            try {
                const res = await callAdmin('admin.cluster.nodes', {});
                if (!alive) return;
                clearNode(clusterHost);
                if (Array.isArray(res)) {
                    if (res.length === 0) {
                        append(clusterHost, emptyState({
                            icon: 'server',
                            title: '暂无集群节点信息',
                            text: '未返回任何节点记录。'
                        }));
                    } else {
                        const rows = res.map(function (n) {
                            const node = (n && typeof n === 'object') ? n : {};
                            const stale = !!node.stale;
                            return h('tr', null,
                                h('td', null, h('span', { class: 'air-mono' },
                                    safeStr(node.node_id) || '—')),
                                h('td', null, h('span', { class: 'air-mono' },
                                    safeStr(node.addr) || '—')),
                                h('td', { class: 'air-mono' },
                                    safeStr(node.state_version !== undefined
                                        ? node.state_version : '—')),
                                h('td', { class: 'air-mono' },
                                    safeStr(node.inflight !== undefined
                                        ? node.inflight : '—')),
                                h('td', { class: 'air-mono' },
                                    fmtMsSafe(node.age_ms)),
                                h('td', null, h('span', {
                                    class: 'air-mono',
                                    title: fmtTimeSafe(node.started_ms)
                                }, fmtDateSafe(node.started_ms))),
                                h('td', null, stale
                                    ? badge('过期（stale）', 'warning')
                                    : badge('正常', 'success')));
                        });
                        append(clusterHost, table([
                            'Node ID', '地址', 'State 版本', '在飞请求',
                            '心跳年龄', '启动时间', '状态'
                        ], rows));
                    }
                } else {
                    append(clusterHost, jsonView(res));
                }
            } catch (err) {
                if (!alive) return;
                clearNode(clusterHost);
                if (isUnsup(err)) append(clusterHost, unsupCard(err));
                else {
                    append(clusterHost, alertBox('加载集群节点失败：'
                        + errText(err), 'danger', '加载失败'));
                }
                DOM.toast('加载集群节点失败：' + errText(err), 'error');
            } finally {
                if (alive) setBusy(clusterBtn, false);
            }
        }

        async function refreshAll() {
            setBusy(refreshAllBtn, true, '刷新中…');
            try {
                await Promise.all([
                    loadVersion(),
                    loadStats(),
                    loadUsage(),
                    loadCluster()
                ]);
            } finally {
                if (alive) setBusy(refreshAllBtn, false);
            }
        }

        loadVersion();
        loadStats();
        loadUsage();
        loadCluster();
    }

    /* ---- 注册 7 个管理视图 --------------------------------------------- */

    Air.registerView('admin/users', {
        title: '用户管理',
        icon: 'users',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderUsers
    });
    Air.registerView('admin/keys', {
        title: 'Key 管理',
        icon: 'key',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderKeys
    });
    Air.registerView('admin/providers', {
        title: '供应商',
        icon: 'server',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderProviders
    });
    Air.registerView('admin/models', {
        title: '模型与绑定',
        icon: 'cube',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderModels
    });
    Air.registerView('admin/limits', {
        title: '限额与配额',
        icon: 'shield',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderLimits
    });
    Air.registerView('admin/audit', {
        title: '审计日志',
        icon: 'logs',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderAudit
    });
    Air.registerView('admin/observability', {
        title: '观测与状态',
        icon: 'cpu',
        group: '管理',
        nav: true,
        minRole: 'admin',
        render: renderObservability
    });
})();
