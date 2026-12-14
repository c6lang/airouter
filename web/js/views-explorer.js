/* views-explorer.js — MCP 操作浏览器（explorer）与运维观测（ops）
 *
 * 只依赖 docs/WEB.md §3 的全局契约：window.AirDOM / window.AirAPI / window.Air。
 * 所有动态文本走 DOM API（AirDOM.h / textContent），不拼 HTML 字符串、不用内联事件，
 * 以满足 index.html 的 CSP。视图状态全部留在 render 闭包内，离开视图时通过
 * Air.onLeave 清理定时器与在飞请求标记。
 */
(function () {
    'use strict';

    /* ---------------- 通用小工具（无跨视图可变状态） ---------------- */

    function h(tag, attrs, ...children) {
        const D = window.AirDOM;
        const clean = children.filter(function (c) {
            return c !== null && c !== undefined && c !== false;
        });
        return D.h(tag, attrs || {}, ...clean);
    }

    function clearEl(el) {
        if (!el) return;
        const D = window.AirDOM;
        if (D && typeof D.clear === 'function') {
            try { D.clear(el); return; } catch (_) { /* fall through */ }
        }
        while (el.firstChild) el.removeChild(el.firstChild);
    }

    function toast(msg, type, title) {
        const D = window.AirDOM;
        if (D && typeof D.toast === 'function') {
            try { D.toast(msg, type || 'info', title || ''); return; } catch (_) {}
        }
        const Air = window.Air;
        if (Air && typeof Air.toast === 'function') {
            try { Air.toast(msg, type || 'info', title || ''); return; } catch (_) {}
        }
        if (window.console && typeof console.log === 'function') {
            console.log('[airouter] ' + String(msg));
        }
    }

    function icon(name, size) {
        const D = window.AirDOM;
        if (D && typeof D.icon === 'function') {
            try { return D.icon(name, size || 16); } catch (_) {}
        }
        return h('span', { class: 'air-icon-fallback', 'aria-hidden': 'true' }, '');
    }

    function fmtTime(ts) {
        if (ts === null || ts === undefined || ts === '') return '—';
        const D = window.AirDOM;
        if (D && typeof D.fmtTime === 'function') {
            try { const s = D.fmtTime(ts); if (s) return s; } catch (_) {}
        }
        const d = new Date(Number(ts));
        if (isNaN(d.getTime())) return String(ts);
        return d.toLocaleString();
    }

    function fmtAgo(ts) {
        if (ts === null || ts === undefined || ts === '') return '—';
        const D = window.AirDOM;
        if (D && typeof D.fmtAgo === 'function') {
            try { const s = D.fmtAgo(ts); if (s) return s; } catch (_) {}
        }
        const diff = Date.now() - Number(ts);
        if (!isFinite(diff)) return String(ts);
        const sec = Math.max(0, Math.round(diff / 1000));
        if (sec < 60) return sec + ' 秒前';
        if (sec < 3600) return Math.round(sec / 60) + ' 分钟前';
        if (sec < 86400) return Math.round(sec / 3600) + ' 小时前';
        return Math.round(sec / 86400) + ' 天前';
    }

    function fmtMs(ms) {
        if (typeof ms !== 'number' || !isFinite(ms)) return '—';
        const D = window.AirDOM;
        if (D && typeof D.fmtMs === 'function') {
            try { const s = D.fmtMs(ms); if (s) return s; } catch (_) {}
        }
        return (ms < 10 ? ms.toFixed(1) : String(Math.round(ms))) + ' ms';
    }

    function nowMs() {
        if (window.performance && typeof window.performance.now === 'function') {
            return window.performance.now();
        }
        return Date.now();
    }

    function jsonViewEl(value) {
        const D = window.AirDOM;
        if (D && typeof D.jsonView === 'function') {
            try { return D.jsonView(value); } catch (_) {}
        }
        let text = '';
        try {
            text = value === undefined ? 'undefined' : JSON.stringify(value, null, 2);
        } catch (_) {
            text = String(value);
        }
        if (text === undefined) text = String(value);
        return h('pre', { class: 'json-view air-json' }, text);
    }

    function copyValue(value) {
        if (typeof value === 'string') return value;
        if (value === undefined) return '';
        try {
            return JSON.stringify(value, null, 2);
        } catch (_) {
            return String(value);
        }
    }

    function copyText(text, okMsg) {
        const D = window.AirDOM;
        if (D && typeof D.copy === 'function') {
            try { D.copy(String(text), okMsg || '已复制'); return; } catch (_) {}
        }
        if (navigator.clipboard &&
            typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(String(text)).then(function () {
                toast(okMsg || '已复制', 'success');
            }).catch(function () {
                toast('复制失败，请手动选择文本', 'error');
            });
            return;
        }
        toast('当前环境不支持剪贴板', 'warn');
    }

    function alertBox(text, variant, title) {
        const D = window.AirDOM;
        if (D && typeof D.alertBox === 'function') {
            try {
                const el = D.alertBox(String(text), variant || 'info', title || '');
                if (el) return el;
            } catch (_) {}
        }
        const v = variant || 'info';
        return h('div', { class: 'alert alert-' + v, role: 'alert' },
            title ? h('div', { class: 'fw-semibold mb-1' }, String(title)) : null,
            h('div', {}, String(text))
        );
    }

    function emptyState(opts) {
        const D = window.AirDOM;
        if (D && typeof D.emptyState === 'function') {
            try {
                const el = D.emptyState(opts || {});
                if (el) return el;
            } catch (_) {}
        }
        const o = opts || {};
        return h('div', { class: 'air-empty' },
            o.title ? h('div', { class: 'fw-semibold' }, String(o.title)) : null,
            o.text ? h('div', { class: 'air-muted small mt-1' }, String(o.text)) : null,
            o.action || null
        );
    }

    function loadingBlock(text) {
        const D = window.AirDOM;
        if (D && typeof D.loadingBlock === 'function') {
            try {
                const el = D.loadingBlock(String(text || '加载中…'));
                if (el) return el;
            } catch (_) {}
        }
        return h('div', { class: 'ex-loading' },
            h('span', {
                class: 'spinner-border spinner-border-sm', 'aria-hidden': 'true'
            }),
            h('span', {}, String(text || '加载中…'))
        );
    }

    function badgeEl(text, kind, prefix) {
        const p = prefix || 'ex';
        return h('span', {
            class: 'air-badge ' + p + '-badge ' + p + '-badge-' + (kind || 'muted')
        }, String(text));
    }

    function dotEl(kind) {
        return h('span', {
            class: 'air-dot air-pulse ' + (kind || 'idle'),
            'aria-hidden': 'true'
        });
    }

    function titleRow(iconName, text, prefix) {
        return h('div', {
            class: 'air-panel-title ' + (prefix || 'ex') + '-title-row'
        }, icon(iconName, 16), h('span', {}, text));
    }

    function safeCan(role) {
        const Air = window.Air;
        if (Air && typeof Air.can === 'function') {
            try { return !!Air.can(role); } catch (_) { return false; }
        }
        return false;
    }

    function registerCleanup(fn) {
        const Air = window.Air;
        if (Air && typeof Air.onLeave === 'function') {
            try { Air.onLeave(fn); } catch (_) {}
        }
    }

    function sanitizeId(name) {
        return String(name == null ? '' : name).replace(/[^A-Za-z0-9_-]/g, '_');
    }

    function normalizeType(prop) {
        if (!prop || typeof prop !== 'object') return 'string';
        let t = prop.type;
        if (Array.isArray(t)) {
            t = t.find(function (x) { return x && x !== 'null'; }) || 'string';
        }
        if (typeof t !== 'string') t = 'string';
        t = t.toLowerCase();
        if (t === 'int' || t === 'int64' || t === 'uint') return 'integer';
        if (t === 'float' || t === 'double') return 'number';
        if (t === 'bool') return 'boolean';
        if (t === 'str') return 'string';
        if (t === 'array' || t === 'object' || t === 'number' ||
            t === 'integer' || t === 'boolean' || t === 'string') {
            return t;
        }
        return 'string';
    }

    function isOpError(err) {
        if (!err) return false;
        const A = window.AirAPI;
        if (A && A.OpError && err instanceof A.OpError) return true;
        if (err.name === 'OpError') return true;
        if (err.status === undefined && typeof err.code === 'string' &&
            /^(INVAL|NOTFOUND|DENIED|CONFLICT|LIMIT|STATE|UNSUP|ERROR)$/
                .test(err.code)) {
            return true;
        }
        return false;
    }

    function errorSummary(err) {
        if (!err) {
            return {
                isOp: false, status: null, code: null, type: null,
                message: '未知错误', body: null, text: '未知错误', title: '失败'
            };
        }
        if (isOpError(err)) {
            const code = err.code || 'ERROR';
            const message = err.message || String(err);
            return {
                isOp: true, status: null, code: code, type: null,
                message: message, body: null,
                text: code + ': ' + message,
                title: '操作失败（' + code + '）'
            };
        }
        const status = typeof err.status === 'number'
            ? err.status
            : (err.status ? Number(err.status) : null);
        const code = err.code != null ? String(err.code) : null;
        const type = err.type != null ? String(err.type) : null;
        const message = err.message ||
            (err.body && err.body.error && err.body.error.message) ||
            String(err);
        const body = err.body !== undefined ? err.body : null;
        let text = '';
        if (status) text += 'HTTP ' + status + ' ';
        if (code) text += '[' + code + '] ';
        text += message;
        return {
            isOp: false, status: status, code: code, type: type,
            message: message, body: body, text: text.trim(),
            title: status ? ('请求失败（HTTP ' + status + '）') : '请求失败'
        };
    }

    function codeBadgeKind(code) {
        const c = String(code || '').toUpperCase();
        if (c === 'UNSUP' || c === 'INVAL' || c === 'NOTFOUND' || c === 'LIMIT') {
            return 'warn';
        }
        if (c === 'DENIED' || c === 'CONFLICT' || c === 'STATE') return 'err';
        return 'muted';
    }

    function codeHint(code) {
        switch (String(code || '').toUpperCase()) {
        case 'UNSUP':
            return '后端尚未实现该操作（UNSUP），页面不会伪造数据。';
        case 'DENIED':
            return '当前角色或端点无权限调用该操作（DENIED）。';
        case 'INVAL':
            return '参数未通过 schema 校验（INVAL）。';
        case 'NOTFOUND':
            return '目标对象不存在或当前身份不可见（NOTFOUND）。';
        case 'CONFLICT':
            return '与现有状态冲突（CONFLICT），例如仍有绑定。';
        case 'LIMIT':
            return '触发了数量或配额上限（LIMIT）。';
        case 'STATE':
            return 'State 快照不可用或已变化（STATE）。';
        default:
            return '';
        }
    }

    function statusHint(status) {
        if (status === 401) return '未认证或令牌已过期，请重新登录。';
        if (status === 403) return '当前角色权限不足（403）。';
        if (status === 404) return '接口或资源不存在（404）。';
        if (status === 429) return '请求过于频繁（429），请稍后重试。';
        if (status >= 500) return '服务端错误，请稍后重试。';
        return '';
    }

    function scopeKind(scope) {
        const s = String(scope || '').toLowerCase();
        if (s === 'superadmin') return 'warn';
        if (s === 'admin') return 'accent';
        if (s === 'user') return 'info';
        return 'muted';
    }

    function errorBlock(err, retryFn, title, prefix) {
        const p = prefix || 'ex';
        const info = errorSummary(err);
        const box = h('div', { class: p + '-error-block' });
        box.appendChild(alertBox(info.text, 'danger', title || info.title));
        if (typeof retryFn === 'function') {
            const btn = h('button', {
                type: 'button', class: 'btn btn-sm air-btn-ghost'
            }, icon('refresh', 14), h('span', {}, '重试'));
            btn.addEventListener('click', retryFn);
            box.appendChild(h('div', { class: 'mt-1' }, btn));
        }
        return box;
    }

    /* 优先用 AirDOM.field；若契约实现缺字段或抛错，退化为本地 Bootstrap 表单组 */
    function fallbackField(o) {
        const id = o.id || ('f-' + sanitizeId(o.name));
        let input = null;
        if (o.type === 'select') {
            const opts = (o.options || []).map(function (opt) {
                const a = { value: String(opt.value) };
                if (String(opt.value) === String(o.value == null ? '' : o.value)) {
                    a.selected = true;
                }
                return h('option', a, String(opt.label));
            });
            const attrs = { id: id, name: o.name, class: 'form-select' };
            if (o.required) attrs.required = true;
            if (o.disabled) attrs.disabled = true;
            input = h('select', attrs, ...opts);
            input.value = o.value == null ? '' : String(o.value);
        } else if (o.type === 'textarea' || o.type === 'json') {
            const attrs = {
                id: id, name: o.name,
                class: 'form-control' + (o.type === 'json' ? ' air-input-mono' : ''),
                rows: o.rows || 3, spellcheck: 'false'
            };
            if (o.placeholder) attrs.placeholder = o.placeholder;
            if (o.required) attrs.required = true;
            if (o.disabled) attrs.disabled = true;
            input = h('textarea', attrs);
            input.value = o.value == null ? '' : String(o.value);
        } else if (o.type === 'checkbox') {
            const attrs = {
                id: id, name: o.name, type: 'checkbox', class: 'form-check-input'
            };
            if (o.disabled) attrs.disabled = true;
            input = h('input', attrs);
            input.checked = !!o.value;
        } else {
            const attrs = {
                id: id, name: o.name,
                type: o.type === 'number' ? 'number' : 'text',
                class: 'form-control'
            };
            if (o.placeholder) attrs.placeholder = o.placeholder;
            if (o.required) attrs.required = true;
            if (o.disabled) attrs.disabled = true;
            if (o.min !== undefined) attrs.min = o.min;
            if (o.max !== undefined) attrs.max = o.max;
            if (o.step !== undefined) attrs.step = o.step;
            input = h('input', attrs);
            input.value = o.value == null ? '' : String(o.value);
        }
        if (o.type === 'checkbox') {
            const wrap = h('div', { class: 'mb-3 form-check' },
                input,
                h('label', { class: 'form-check-label', for: id },
                    (o.label || o.name) + (o.required ? ' *' : '')),
                o.hint ? h('div', { class: 'form-text air-hint' }, o.hint) : null
            );
            return { wrap: wrap, input: input };
        }
        const wrap = h('div', { class: 'mb-3' },
            h('label', { class: 'form-label', for: id },
                (o.label || o.name) + (o.required ? ' *' : '')),
            input,
            o.hint ? h('div', { class: 'form-text air-hint' }, o.hint) : null
        );
        return { wrap: wrap, input: input };
    }

    function makeField(opts) {
        const D = window.AirDOM;
        if (D && typeof D.field === 'function') {
            try {
                const res = D.field(opts);
                if (res && res.wrap && res.input) return res;
            } catch (_) { /* fall through to local fallback */ }
        }
        return fallbackField(opts);
    }

    function formatLabels(labels) {
        if (labels === null || labels === undefined) return '';
        if (typeof labels === 'string') return labels;
        if (typeof labels === 'object') {
            const keys = Object.keys(labels).sort();
            if (!keys.length) return '';
            return keys.map(function (k) {
                return k + '="' + String(labels[k]) + '"';
            }).join(' ');
        }
        return String(labels);
    }

    function formatMetricValue(v) {
        if (v === null || v === undefined) return '—';
        if (typeof v === 'number') {
            if (!isFinite(v)) return String(v);
            if (Number.isInteger(v)) return String(v);
            return String(Number(v.toPrecision(12)));
        }
        return String(v);
    }

    function unwrapCallResult(value, opName) {
        if (value && typeof value === 'object' && !Array.isArray(value) &&
            Object.prototype.hasOwnProperty.call(value, 'result') &&
            Object.prototype.hasOwnProperty.call(value, 'op') &&
            value.op === opName) {
            return value.result;
        }
        return value;
    }

    /* ---------------- explorer：MCP 操作浏览器 ---------------- */

    function renderExplorer(container, ctx) {
        const D = window.AirDOM;
        const A = window.AirAPI;
        const Air = window.Air;
        clearEl(container);

        const LIMIT = 50;
        const MAX_HISTORY = 20;
        const canAdmin = safeCan('admin');

        let disposed = false;
        let searchTimer = null;
        let listSeq = 0;
        let descSeq = 0;
        let execSeq = 0;

        let side = 'user';
        let query = '';
        let namespace = '';
        let mutatingFilter = '';
        let offset = 0;

        let listState = {
            loading: false, error: null, ops: [], total: 0,
            hasMore: false, loaded: false
        };
        let selectedOp = null;
        let describeState = { loading: false, error: null, data: null };
        let formMode = 'form';
        let formProps = [];
        let formValues = {};
        let formTouched = {};
        let rawArgs = '{}';
        let formMsg = null;
        let executing = false;
        let resultState = {
            status: 'idle', op: null, side: null, ms: null,
            result: undefined, error: null, ts: null
        };
        let history = [];
        let versionInfo = null;

        let listBody = null;
        let listCount = null;
        let pagerInfo = null;
        let prevBtn = null;
        let nextBtn = null;
        let detailBody = null;
        let resultBody = null;
        let historyBody = null;
        let versionChips = null;
        let formMsgBox = null;
        let previewEl = null;
        let execBtn = null;
        let execBtnLabel = null;

        /* ---- 静态骨架 ---- */
        const root = h('div', { class: 'ex-view' });
        versionChips = h('div', { class: 'ex-version-chips' });
        const pageHead = h('div', { class: 'air-page-head' },
            h('div', {},
                h('h1', { class: 'air-page-title' }, 'MCP 浏览器'),
                h('p', { class: 'air-page-sub' },
                    '按 api.list → api.describe → api.call 渐进浏览并执行 MCP 操作')
            ),
            versionChips
        );

        const sideSelect = h('select', {
            class: 'form-select form-select-sm ex-side-select',
            'aria-label': '选择 MCP 端点'
        },
            h('option', { value: 'user' }, '用户面 /mcp'),
            canAdmin ? h('option', { value: 'admin' }, '管理面 /admin/mcp') : null
        );
        sideSelect.value = side;

        const queryInput = h('input', {
            type: 'search', class: 'form-control form-control-sm air-search',
            placeholder: '搜索操作名 / 摘要（回车立即搜索）',
            'aria-label': '搜索操作', autocomplete: 'off'
        });
        const searchBtn = h('button', {
            type: 'button', class: 'btn btn-sm air-btn-ghost',
            title: '搜索', 'aria-label': '搜索操作'
        }, icon('search', 15), h('span', {}, '搜索'));
        const searchGroup = h('div', {
            class: 'input-group input-group-sm ex-search-group'
        },
            queryInput, searchBtn);

        const nsSelect = h('select', {
            class: 'form-select form-select-sm ex-filter-select',
            'aria-label': '命名空间过滤'
        },
            h('option', { value: '' }, '全部命名空间'),
            h('option', { value: 'user' }, 'user'),
            h('option', { value: 'admin' }, 'admin')
        );
        const mutSelect = h('select', {
            class: 'form-select form-select-sm ex-filter-select',
            'aria-label': '只读/变更过滤'
        },
            h('option', { value: '' }, '全部操作'),
            h('option', { value: 'read' }, '只读'),
            h('option', { value: 'mutate' }, '变更')
        );
        const refreshBtn = h('button', {
            type: 'button', class: 'btn btn-sm air-btn-ghost',
            title: '刷新操作列表与版本信息', 'aria-label': '刷新操作列表'
        }, icon('refresh', 15), h('span', {}, '刷新'));

        const toolbar = h('div', { class: 'air-toolbar ex-toolbar' },
            h('div', { class: 'ex-control' },
                h('span', { class: 'ex-control-label' }, '端点'), sideSelect),
            h('div', { class: 'ex-control ex-control-grow' },
                h('span', { class: 'ex-control-label' }, '搜索'), searchGroup),
            h('div', { class: 'ex-control' },
                h('span', { class: 'ex-control-label' }, '命名空间'), nsSelect),
            h('div', { class: 'ex-control' },
                h('span', { class: 'ex-control-label' }, '类型'), mutSelect),
            h('div', { class: 'ex-toolbar-actions' }, refreshBtn)
        );

        listBody = h('div', { class: 'ex-list-body' });
        listCount = h('span', { class: 'ex-list-count air-muted' }, '');
        pagerInfo = h('span', { class: 'ex-pager-info air-muted' }, '');
        prevBtn = h('button', {
            type: 'button', class: 'btn btn-sm air-btn-ghost'
        }, '上一页');
        nextBtn = h('button', {
            type: 'button', class: 'btn btn-sm air-btn-ghost'
        }, '下一页');
        const pager = h('div', { class: 'ex-pager' },
            pagerInfo,
            h('div', { class: 'ex-pager-btns' }, prevBtn, nextBtn)
        );
        const listPanel = h('section', { class: 'air-panel ex-list-panel' },
            h('div', { class: 'air-panel-head' },
                titleRow('terminal', '操作列表', 'ex'),
                listCount
            ),
            h('div', { class: 'air-panel-body ex-list-body-wrap' }, listBody),
            pager
        );

        detailBody = h('div', { class: 'ex-detail-body' });
        const detailPanel = h('section', { class: 'air-panel ex-detail-panel' },
            h('div', { class: 'air-panel-head' },
                titleRow('settings', '操作详情与参数', 'ex')
            ),
            h('div', { class: 'air-panel-body' }, detailBody)
        );

        resultBody = h('div', { class: 'ex-result-body' });
        const resultPanel = h('section', { class: 'air-panel ex-result-panel' },
            h('div', { class: 'air-panel-head' },
                titleRow('play', '执行结果', 'ex')
            ),
            h('div', { class: 'air-panel-body' }, resultBody)
        );

        historyBody = h('div', { class: 'ex-history-body' });
        const historyPanel = h('section', { class: 'air-panel ex-history-panel' },
            h('div', { class: 'air-panel-head' },
                titleRow('clock', '最近调用历史', 'ex'),
                h('span', { class: 'ex-history-hint air-muted' },
                    '最多 20 条 · 仅记录操作名/端点/耗时/状态，不保存参数与结果')
            ),
            h('div', { class: 'air-panel-body' }, historyBody)
        );

        const layout = h('div', { class: 'ex-layout' },
            listPanel,
            h('div', { class: 'ex-right' }, detailPanel, resultPanel)
        );

        root.appendChild(pageHead);
        root.appendChild(toolbar);
        root.appendChild(layout);
        root.appendChild(historyPanel);
        container.appendChild(root);

        /* ---- 参数构建与校验 ---- */
        function buildFieldOpts(f) {
            const prop = f.prop;
            const label = f.name;
            const hints = [];
            if (prop.description) hints.push(String(prop.description));
            if (f.type === 'integer' || f.type === 'number') {
                const mn = typeof prop.minimum === 'number' ? prop.minimum : prop.min;
                const mx = typeof prop.maximum === 'number' ? prop.maximum : prop.max;
                if (typeof mn === 'number' && typeof mx === 'number') {
                    hints.push('范围 ' + mn + '–' + mx);
                } else if (typeof mn === 'number') {
                    hints.push('≥ ' + mn);
                } else if (typeof mx === 'number') {
                    hints.push('≤ ' + mx);
                }
            }
            const hint = hints.join(' · ');
            const cur = formValues[f.name];
            const id = 'ex-field-' + sanitizeId(f.name);
            if (Array.isArray(prop.enum)) {
                const opts = [{ value: '', label: f.required ? '请选择…' : '（未设置）' }];
                prop.enum.forEach(function (v) {
                    opts.push({ value: String(v), label: String(v) });
                });
                return {
                    label: label, name: f.name, type: 'select',
                    value: cur === undefined || cur === null ? '' : String(cur),
                    options: opts, hint: hint, required: f.required, id: id
                };
            }
            if (f.type === 'boolean') {
                return {
                    label: label, name: f.name, type: 'checkbox',
                    value: cur === true, hint: hint,
                    required: f.required, id: id
                };
            }
            if (f.type === 'integer' || f.type === 'number') {
                const o = {
                    label: label, name: f.name, type: 'number',
                    value: cur === undefined || cur === null ? '' : String(cur),
                    placeholder: f.required ? '必填' : '可选',
                    hint: hint, required: f.required, id: id
                };
                const mn = typeof prop.minimum === 'number' ? prop.minimum : prop.min;
                const mx = typeof prop.maximum === 'number' ? prop.maximum : prop.max;
                if (typeof mn === 'number') o.min = mn;
                if (typeof mx === 'number') o.max = mx;
                o.step = f.type === 'integer'
                    ? 1
                    : (typeof prop.multipleOf === 'number' ? prop.multipleOf : 'any');
                return o;
            }
            if (f.type === 'object' || f.type === 'array') {
                return {
                    label: label, name: f.name, type: 'json',
                    value: cur === undefined || cur === null ? '' : String(cur),
                    placeholder: f.type === 'array' ? '[...]' : '{...}',
                    hint: hint, required: f.required, rows: 5, id: id
                };
            }
            const descLen = prop.description ? String(prop.description).length : 0;
            const longText = descLen > 80 || prop.format === 'textarea' ||
                f.name.indexOf('note') >= 0;
            if (longText) {
                return {
                    label: label, name: f.name, type: 'textarea',
                    value: cur === undefined || cur === null ? '' : String(cur),
                    placeholder: f.required ? '必填' : '可选',
                    hint: hint, required: f.required, rows: 4, id: id
                };
            }
            return {
                label: label, name: f.name, type: 'text',
                value: cur === undefined || cur === null ? '' : String(cur),
                placeholder: f.required ? '必填' : '可选',
                hint: hint, required: f.required, id: id
            };
        }

        function buildArgsFromForm(validate) {
            const errors = [];
            const args = {};
            formProps.forEach(function (f) {
                const prop = f.prop;
                const name = f.name;
                const type = f.type;
                let val = formValues[name];
                const touched = !!formTouched[name];
                const hasDefault =
                    Object.prototype.hasOwnProperty.call(prop, 'default') &&
                    prop.default !== null && prop.default !== undefined;

                if (type === 'boolean') {
                    if (typeof val === 'boolean') { args[name] = val; return; }
                    if (touched) { args[name] = !!val; return; }
                    if (hasDefault) { args[name] = !!prop.default; return; }
                    if (f.required) { args[name] = false; return; }
                    return;
                }
                if (type === 'object' || type === 'array') {
                    if (val === undefined || val === null ||
                        String(val).trim() === '') {
                        if (f.required) errors.push('必填字段 ' + name + ' 未填写');
                        return;
                    }
                    let parsed = null;
                    try { parsed = JSON.parse(String(val)); } catch (_) {
                        errors.push('字段 ' + name + ' 不是合法 JSON');
                        return;
                    }
                    if (type === 'array' && !Array.isArray(parsed)) {
                        errors.push('字段 ' + name + ' 必须是数组');
                        return;
                    }
                    if (type === 'object' && (!parsed || typeof parsed !== 'object' ||
                        Array.isArray(parsed))) {
                        errors.push('字段 ' + name + ' 必须是对象');
                        return;
                    }
                    args[name] = parsed;
                    return;
                }
                if (type === 'integer' || type === 'number') {
                    if (val === undefined || val === null ||
                        String(val).trim() === '') {
                        if (hasDefault && !touched) {
                            val = prop.default;
                        } else {
                            if (f.required) errors.push('必填字段 ' + name + ' 未填写');
                            return;
                        }
                    }
                    const num = Number(val);
                    if (!isFinite(num) ||
                        (type === 'integer' && !Number.isInteger(num))) {
                        errors.push('字段 ' + name + ' 必须是' +
                            (type === 'integer' ? '整数' : '数字'));
                        return;
                    }
                    if (typeof prop.minimum === 'number' && num < prop.minimum) {
                        errors.push('字段 ' + name + ' 不能小于 ' + prop.minimum);
                        return;
                    }
                    if (typeof prop.maximum === 'number' && num > prop.maximum) {
                        errors.push('字段 ' + name + ' 不能大于 ' + prop.maximum);
                        return;
                    }
                    args[name] = num;
                    return;
                }
                if (val === undefined || val === null || String(val) === '') {
                    if (hasDefault && !touched) {
                        val = prop.default;
                    } else {
                        if (f.required) errors.push('必填字段 ' + name + ' 未填写');
                        return;
                    }
                }
                if (Array.isArray(prop.enum)) {
                    let found = false;
                    let matched = val;
                    for (let i = 0; i < prop.enum.length; i++) {
                        if (String(prop.enum[i]) === String(val)) {
                            matched = prop.enum[i];
                            found = true;
                            break;
                        }
                    }
                    if (!found) {
                        errors.push('字段 ' + name + ' 必须是枚举值之一');
                        return;
                    }
                    args[name] = matched;
                    return;
                }
                args[name] = String(val);
            });
            if (validate && errors.length) {
                return { ok: false, errors: errors, args: args };
            }
            return { ok: true, errors: errors, args: args };
        }

        function parseRawArgs() {
            const text = String(rawArgs == null ? '' : rawArgs).trim();
            if (!text) return { ok: true, value: {} };
            let value = null;
            try { value = JSON.parse(text); } catch (err) {
                return {
                    ok: false,
                    error: 'args 不是合法 JSON：' +
                        (err && err.message ? err.message : String(err))
                };
            }
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                return { ok: false, error: 'args 必须是一个 JSON 对象（不能是数组/null/标量）' };
            }
            return { ok: true, value: value };
        }

        function getArgs(validate) {
            if (formMode === 'json') {
                const p = parseRawArgs();
                if (!p.ok) return { ok: false, errors: [p.error], args: null };
                return { ok: true, errors: [], args: p.value };
            }
            return buildArgsFromForm(validate);
        }

        function initForm(data) {
            formMode = 'form';
            formValues = {};
            formTouched = {};
            formMsg = null;
            rawArgs = '{}';
            const schema = data && data.input_schema &&
                typeof data.input_schema === 'object' ? data.input_schema : {};
            const props = schema.properties && typeof schema.properties === 'object' &&
                !Array.isArray(schema.properties) ? schema.properties : {};
            const required = Array.isArray(schema.required) ? schema.required : [];
            formProps = Object.keys(props).map(function (name) {
                const prop = props[name] && typeof props[name] === 'object'
                    ? props[name] : {};
                const type = normalizeType(prop);
                const isReq = required.indexOf(name) >= 0;
                if (Object.prototype.hasOwnProperty.call(prop, 'default') &&
                    prop.default !== null && prop.default !== undefined) {
                    formValues[name] = prop.default;
                } else {
                    formValues[name] = undefined;
                }
                return { name: name, prop: prop, type: type, required: isReq };
            });
            rawArgs = JSON.stringify(buildArgsFromForm(false).args || {}, null, 2);
        }

        function updateArgsPreview() {
            if (!previewEl) return;
            clearEl(previewEl);
            if (formMode === 'json') {
                const p = parseRawArgs();
                if (!p.ok) {
                    previewEl.appendChild(h('div', { class: 'ex-preview-error' },
                        icon('alert', 14), h('span', {}, p.error)));
                    return;
                }
                previewEl.appendChild(jsonViewEl(p.value));
                return;
            }
            const built = buildArgsFromForm(false);
            previewEl.appendChild(jsonViewEl(built.args || {}));
        }

        function showFormErrors(errors) {
            if (!formMsgBox) return;
            clearEl(formMsgBox);
            if (!errors || !errors.length) return;
            const list = h('ul', { class: 'ex-error-list' },
                ...errors.map(function (e) { return h('li', {}, String(e)); }));
            formMsgBox.appendChild(h('div', {
                class: 'alert alert-danger py-2 px-3 mb-0', role: 'alert'
            }, h('strong', {}, '参数校验失败'), list));
        }

        function buildFormFields(parent) {
            if (!formProps.length) {
                parent.appendChild(h('div', { class: 'ex-no-params' },
                    icon('info', 15), h('span', {}, '该操作无需参数（args = {}）。')));
                return;
            }
            const grid = h('div', { class: 'ex-form-grid' });
            formProps.forEach(function (f) {
                const fw = makeField(buildFieldOpts(f));
                const input = fw.input;
                const wrap = fw.wrap;
                const descLen = f.prop.description
                    ? String(f.prop.description).length : 0;
                if ((f.type === 'string' && descLen > 80) ||
                    f.type === 'object' || f.type === 'array') {
                    wrap.classList.add('ex-field-wide');
                }
                const handler = function () {
                    if (f.type === 'boolean') formValues[f.name] = !!input.checked;
                    else formValues[f.name] = input.value;
                    formTouched[f.name] = true;
                    formMsg = null;
                    if (formMsgBox) clearEl(formMsgBox);
                    updateArgsPreview();
                };
                input.addEventListener('input', handler);
                input.addEventListener('change', handler);
                grid.appendChild(wrap);
            });
            parent.appendChild(grid);
        }

        function buildRawArea(parent) {
            const ta = h('textarea', {
                class: 'form-control air-input-mono ex-raw-textarea',
                rows: 8, spellcheck: 'false',
                'aria-label': 'args JSON 原始输入'
            });
            ta.value = rawArgs;
            ta.addEventListener('input', function () {
                rawArgs = ta.value;
                formMsg = null;
                if (formMsgBox) clearEl(formMsgBox);
                updateArgsPreview();
            });
            parent.appendChild(h('div', { class: 'ex-raw-block' },
                ta,
                h('div', { class: 'air-hint' },
                    'JSON 原始模式直接编辑整个 args 对象；执行前仅校验它是 JSON 对象，schema 由服务端校验。')
            ));
        }

        function renderDetail() {
            clearEl(detailBody);
            formMsgBox = null;
            previewEl = null;
            execBtn = null;
            execBtnLabel = null;

            if (!selectedOp) {
                detailBody.appendChild(emptyState({
                    icon: 'terminal',
                    title: '选择一个操作',
                    text: '从左侧列表点击操作，查看摘要与 input_schema 动态表单并执行。'
                }));
                return;
            }
            if (describeState.loading) {
                detailBody.appendChild(loadingBlock('加载操作定义…'));
                return;
            }
            if (describeState.error) {
                detailBody.appendChild(errorBlock(
                    describeState.error,
                    function () { loadDescribe(selectedOp); },
                    '加载操作定义失败', 'ex'));
                return;
            }
            const d = describeState.data;
            if (!d) {
                detailBody.appendChild(emptyState({
                    icon: 'alert', title: '没有操作定义', text: 'api.describe 返回为空。'
                }));
                return;
            }

            const head = h('div', { class: 'ex-detail-head' },
                h('div', { class: 'ex-detail-title-row' },
                    h('code', { class: 'ex-op-title' }, d.op || selectedOp),
                    badgeEl(d.mutating ? '变更操作' : '只读操作',
                        d.mutating ? 'warn' : 'ok', 'ex'),
                    badgeEl('scope: ' + (d.scope || '?'), scopeKind(d.scope), 'ex'),
                    badgeEl('side: ' + side, side === 'admin' ? 'accent' : 'info', 'ex')
                ),
                h('p', { class: 'ex-detail-summary' }, d.summary || '（无摘要）'),
                d.description && d.description !== d.summary
                    ? h('p', { class: 'ex-detail-desc air-muted' }, d.description)
                    : null
            );
            detailBody.appendChild(head);
            if (d.mutating) {
                detailBody.appendChild(h('div', { class: 'ex-mutating-note' },
                    icon('alert', 15),
                    h('span', {}, '这是变更操作：成功后可能修改 State 并写入审计。')
                ));
            }

            const formBtn = h('button', {
                type: 'button',
                class: 'btn btn-sm ' + (formMode === 'form'
                    ? 'air-btn-primary' : 'air-btn-ghost'),
                'aria-pressed': formMode === 'form' ? 'true' : 'false'
            }, '表单模式');
            const jsonBtn = h('button', {
                type: 'button',
                class: 'btn btn-sm ' + (formMode === 'json'
                    ? 'air-btn-primary' : 'air-btn-ghost'),
                'aria-pressed': formMode === 'json' ? 'true' : 'false'
            }, 'JSON 原始模式');
            formBtn.addEventListener('click', function () { switchMode('form'); });
            jsonBtn.addEventListener('click', function () { switchMode('json'); });
            detailBody.appendChild(h('div', { class: 'ex-mode-bar' },
                h('div', { class: 'ex-mode-switch' }, formBtn, jsonBtn),
                h('span', { class: 'air-hint' }, formMode === 'json'
                    ? '直接编辑 args 对象（须为 JSON 对象）'
                    : '必填项标 *；留空的可选字段不会进入 args')
            ));

            if (formMode === 'form') buildFormFields(detailBody);
            else buildRawArea(detailBody);

            formMsgBox = h('div', { class: 'ex-form-msg' });
            detailBody.appendChild(formMsgBox);
            if (formMsg && formMsg.length) showFormErrors(formMsg);

            previewEl = h('div', { class: 'ex-args-preview' });
            detailBody.appendChild(h('div', { class: 'ex-preview-block' },
                h('div', { class: 'ex-preview-head' },
                    h('span', { class: 'ex-section-label' }, '生成的 args 预览')),
                previewEl
            ));
            updateArgsPreview();

            const execAttrs = {
                type: 'button',
                class: 'btn btn-sm air-btn-primary ex-exec-btn'
            };
            if (executing) execAttrs.disabled = true;
            execBtnLabel = h('span', {}, executing ? '执行中…' : '执行');
            execBtn = h('button', execAttrs,
                icon('play', 15),
                execBtnLabel
            );
            execBtn.addEventListener('click', executeOp);
            const resetBtn = h('button', {
                type: 'button', class: 'btn btn-sm air-btn-ghost'
            }, icon('refresh', 14), h('span', {}, '重置'));
            resetBtn.addEventListener('click', resetForm);
            detailBody.appendChild(h('div', { class: 'ex-form-actions' },
                execBtn, resetBtn));
        }

        function switchMode(nextMode) {
            if (nextMode === formMode) return;
            if (nextMode === 'json') {
                const built = buildArgsFromForm(false);
                rawArgs = JSON.stringify(built.args || {}, null, 2);
                formMode = 'json';
                formMsg = null;
                renderDetail();
                return;
            }
            const parsed = parseRawArgs();
            if (!parsed.ok) {
                toast(parsed.error || 'JSON 无效，无法切回表单模式', 'error');
                return;
            }
            const obj = parsed.value;
            const known = {};
            formProps.forEach(function (f) { known[f.name] = true; });
            const unknown = Object.keys(obj).filter(function (k) { return !known[k]; });
            formProps.forEach(function (f) {
                if (!Object.prototype.hasOwnProperty.call(obj, f.name)) return;
                const v = obj[f.name];
                if (f.type === 'boolean') {
                    formValues[f.name] = v === true || v === 1 || v === 'true';
                } else if (f.type === 'object' || f.type === 'array') {
                    formValues[f.name] = JSON.stringify(v);
                } else {
                    formValues[f.name] = v === null || v === undefined
                        ? undefined : String(v);
                }
                formTouched[f.name] = true;
            });
            formMode = 'form';
            formMsg = null;
            if (unknown.length) {
                toast('已忽略未在 schema 中定义的字段：' + unknown.join(', '), 'warn');
            }
            renderDetail();
        }

        function resetForm() {
            formMsg = null;
            if (formMode === 'json') {
                rawArgs = '{}';
                renderDetail();
            } else {
                if (describeState.data) initForm(describeState.data);
                renderDetail();
            }
            toast('已重置参数', 'info');
        }

        function updateExecButton() {
            if (!execBtn) return;
            execBtn.disabled = !!executing;
            if (execBtnLabel) execBtnLabel.textContent = executing ? '执行中…' : '执行';
        }

        /* ---- 列表 ---- */
        function renderList() {
            clearEl(listBody);
            if (listState.loading) {
                listBody.appendChild(loadingBlock('加载操作列表…'));
            } else if (listState.error) {
                listBody.appendChild(errorBlock(
                    listState.error, function () { loadList(); },
                    '加载操作列表失败', 'ex'));
            } else if (!listState.ops.length) {
                const clearBtn = h('button', {
                    type: 'button', class: 'btn btn-sm air-btn-ghost mt-2'
                }, '清空过滤条件');
                clearBtn.addEventListener('click', function () {
                    query = '';
                    namespace = '';
                    mutatingFilter = '';
                    offset = 0;
                    queryInput.value = '';
                    nsSelect.value = '';
                    mutSelect.value = '';
                    loadList();
                });
                listBody.appendChild(emptyState({
                    icon: 'search',
                    title: '没有匹配的操作',
                    text: '调整搜索词、命名空间或只读/变更过滤后重试。',
                    action: clearBtn
                }));
            } else {
                const list = h('div', { class: 'ex-ops-list' });
                listState.ops.forEach(function (op) {
                    const isActive = selectedOp === op.op;
                    const btn = h('button', {
                        type: 'button',
                        class: 'ex-op-item' + (isActive ? ' active' : ''),
                        'aria-pressed': isActive ? 'true' : 'false',
                        title: op.op
                    },
                        h('span', { class: 'ex-op-name' }, op.op || ''),
                        h('span', { class: 'ex-op-summary' }, op.summary || '（无摘要）'),
                        h('span', { class: 'ex-op-badges' },
                            badgeEl(op.mutating ? '变更' : '只读',
                                op.mutating ? 'warn' : 'ok', 'ex'),
                            badgeEl('scope: ' + (op.scope || '?'),
                                scopeKind(op.scope), 'ex')
                        )
                    );
                    btn.addEventListener('click', function () { selectOp(op.op); });
                    list.appendChild(btn);
                });
                listBody.appendChild(list);
            }

            if (listState.loaded && !listState.error) {
                listCount.textContent = '共 ' + listState.total + ' 个';
            } else {
                listCount.textContent = '';
            }
            if (listState.total > 0 && !listState.error) {
                const start = offset + 1;
                const end = Math.min(offset + LIMIT, listState.total);
                pagerInfo.textContent = '第 ' + start + '–' + end + ' 个 / 共 ' +
                    listState.total + ' 个';
            } else {
                pagerInfo.textContent = listState.loaded && !listState.error
                    ? '共 0 个' : '';
            }
            prevBtn.disabled = listState.loading || offset <= 0;
            nextBtn.disabled = listState.loading || !listState.hasMore;
        }

        async function loadList() {
            if (disposed) return;
            const seq = ++listSeq;
            listState = {
                loading: true, error: null, ops: listState.ops,
                total: listState.total, hasMore: listState.hasMore,
                loaded: listState.loaded
            };
            renderList();
            const opts = { side: side, limit: LIMIT, offset: offset };
            if (query.trim()) opts.query = query.trim();
            if (namespace) opts.namespace = namespace;
            if (mutatingFilter === 'read') opts.mutating = false;
            else if (mutatingFilter === 'mutate') opts.mutating = true;
            try {
                const res = await A.listOps(opts);
                if (disposed || seq !== listSeq) return;
                const ops = res && Array.isArray(res.ops) ? res.ops : [];
                const total = res && typeof res.total === 'number'
                    ? res.total : ops.length;
                listState = {
                    loading: false, error: null, ops: ops, total: total,
                    hasMore: !!(res && res.has_more), loaded: true
                };
                renderList();
            } catch (err) {
                if (disposed || seq !== listSeq) return;
                listState = {
                    loading: false, error: err, ops: [], total: 0,
                    hasMore: false, loaded: true
                };
                renderList();
            }
        }

        /* ---- 详情 / 描述 ---- */
        async function loadDescribe(opName) {
            if (disposed) return;
            const seq = ++descSeq;
            const sideAt = side;
            describeState = { loading: true, error: null, data: null };
            renderDetail();
            try {
                const data = await A.describeOp(opName, sideAt);
                if (disposed || seq !== descSeq || selectedOp !== opName ||
                    side !== sideAt) return;
                describeState = { loading: false, error: null, data: data || null };
                initForm(data);
                renderDetail();
            } catch (err) {
                if (disposed || seq !== descSeq || selectedOp !== opName ||
                    side !== sideAt) return;
                describeState = { loading: false, error: err, data: null };
                renderDetail();
            }
        }

        function selectOp(opName) {
            if (!opName) return;
            selectedOp = opName;
            formMode = 'form';
            formProps = [];
            formValues = {};
            formTouched = {};
            rawArgs = '{}';
            formMsg = null;
            describeState = { loading: true, error: null, data: null };
            if (!executing) {
                resultState = {
                    status: 'idle', op: null, side: null, ms: null,
                    result: undefined, error: null, ts: null
                };
                renderResult();
            }
            renderList();
            renderDetail();
            loadDescribe(opName);
        }

        /* ---- 结果面板 ---- */
        function renderResult() {
            clearEl(resultBody);
            if (resultState.status === 'idle') {
                resultBody.appendChild(emptyState({
                    icon: 'play',
                    title: '尚未执行',
                    text: '填写参数后点击「执行」，结果与错误会显示在这里，不会覆盖参数表单。'
                }));
                return;
            }
            if (resultState.status === 'loading') {
                resultBody.appendChild(h('div', { class: 'ex-result-loading' },
                    h('span', {
                        class: 'spinner-border spinner-border-sm',
                        'aria-hidden': 'true'
                    }),
                    h('span', {}, '正在执行 ' + (resultState.op || '') + ' …')
                ));
                return;
            }
            const meta = h('div', { class: 'ex-result-meta' });
            meta.appendChild(h('code', { class: 'ex-result-op' },
                resultState.op || ''));
            meta.appendChild(badgeEl('side: ' + (resultState.side || '?'),
                resultState.side === 'admin' ? 'accent' : 'info', 'ex'));
            meta.appendChild(h('span', { class: 'ex-result-ms air-mono' },
                icon('clock', 13), ' ' + fmtMs(resultState.ms)));
            meta.appendChild(h('span', { class: 'ex-result-time air-muted' },
                fmtTime(resultState.ts)));

            if (resultState.status === 'success') {
                meta.insertBefore(badgeEl('成功', 'ok', 'ex'), meta.firstChild);
                const copyBtn = h('button', {
                    type: 'button',
                    class: 'btn btn-sm air-btn-ghost ex-copy-btn',
                    title: '复制结果 JSON', 'aria-label': '复制结果'
                }, icon('copy', 14), h('span', {}, '复制结果'));
                copyBtn.addEventListener('click', function () {
                    copyText(copyValue(resultState.result), '结果已复制');
                });
                meta.appendChild(copyBtn);
                resultBody.appendChild(meta);
                resultBody.appendChild(h('div', { class: 'ex-result-json' },
                    jsonViewEl(resultState.result)));
                return;
            }

            const info = errorSummary(resultState.error);
            meta.insertBefore(badgeEl('失败', 'err', 'ex'), meta.firstChild);
            if (info.isOp) {
                meta.appendChild(badgeEl(info.code || 'OpError',
                    codeBadgeKind(info.code), 'ex'));
            } else if (info.status) {
                meta.appendChild(badgeEl('HTTP ' + info.status,
                    info.status >= 500 ? 'err' : 'warn', 'ex'));
            }
            resultBody.appendChild(meta);

            const errKind = info.isOp
                ? codeBadgeKind(info.code)
                : (info.status ? 'err' : 'muted');
            const errBox = h('div', {
                class: 'ex-error-box ex-code-' + errKind
            });
            if (info.isOp) {
                errBox.appendChild(h('div', { class: 'ex-error-line air-mono' },
                    (info.code || 'ERROR') + ': ' + (info.message || '')));
                const hint = codeHint(info.code);
                if (hint) {
                    errBox.appendChild(h('div', { class: 'ex-error-hint' },
                        icon('info', 14), h('span', {}, hint)));
                }
            } else if (info.status) {
                errBox.appendChild(h('div', { class: 'ex-error-line air-mono' },
                    'HTTP ' + info.status +
                    (info.code ? ' · ' + info.code : '') +
                    ': ' + (info.message || '')));
                if (info.type) {
                    errBox.appendChild(h('div', { class: 'ex-error-hint' },
                        'type: ' + info.type));
                }
                const sh = statusHint(info.status);
                if (sh) {
                    errBox.appendChild(h('div', { class: 'ex-error-hint' },
                        icon('info', 14), h('span', {}, sh)));
                }
                if (info.body !== null && info.body !== undefined) {
                    errBox.appendChild(h('details', { class: 'ex-error-details' },
                        h('summary', {}, '错误响应体'),
                        h('div', { class: 'ex-error-json' },
                            jsonViewEl(info.body))
                    ));
                }
            } else {
                errBox.appendChild(h('div', { class: 'ex-error-line air-mono' },
                    info.message || '未知错误'));
            }
            resultBody.appendChild(errBox);
        }

        /* ---- 执行 ---- */
        async function executeOp() {
            if (executing || !selectedOp) return;
            const opName = selectedOp;
            const sideAt = side;
            const checked = getArgs(true);
            if (!checked.ok) {
                formMsg = checked.errors;
                showFormErrors(checked.errors);
                toast((checked.errors && checked.errors[0]) || '参数校验失败', 'error');
                return;
            }
            const args = checked.args || {};
            formMsg = null;
            showFormErrors([]);
            executing = true;
            const seq = ++execSeq;
            updateExecButton();
            resultState = {
                status: 'loading', op: opName, side: sideAt, ms: null,
                result: undefined, error: null, ts: Date.now()
            };
            renderResult();
            const t0 = nowMs();
            try {
                const raw = await A.callOp(opName, args, { side: sideAt });
                const elapsed = Math.max(0, nowMs() - t0);
                const result = unwrapCallResult(raw, opName);
                if (disposed || seq !== execSeq) return;
                executing = false;
                updateExecButton();
                const ts = Date.now();
                resultState = {
                    status: 'success', op: opName, side: sideAt, ms: elapsed,
                    result: result, error: null, ts: ts
                };
                renderResult();
                pushHistory({
                    op: opName, side: sideAt, ok: true,
                    ms: elapsed, ts: ts, code: null
                });
            } catch (err) {
                const elapsed = Math.max(0, nowMs() - t0);
                if (disposed || seq !== execSeq) return;
                executing = false;
                updateExecButton();
                const ts = Date.now();
                resultState = {
                    status: 'error', op: opName, side: sideAt, ms: elapsed,
                    result: undefined, error: err, ts: ts
                };
                renderResult();
                const info = errorSummary(err);
                pushHistory({
                    op: opName, side: sideAt, ok: false, ms: elapsed, ts: ts,
                    code: info.code || (info.status ? 'HTTP ' + info.status : 'ERROR')
                });
            }
        }

        /* ---- 历史 ---- */
        function pushHistory(entry) {
            history.unshift(entry);
            if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
            renderHistory();
        }

        function historyClick(entry) {
            if (disposed || !entry) return;
            if (entry.side === 'admin' && !canAdmin) return;
            if (entry.side !== side) {
                side = entry.side === 'admin' ? 'admin' : 'user';
                sideSelect.value = side;
                namespace = '';
                nsSelect.value = '';
                offset = 0;
                loadList();
                loadVersionInfo();
            }
            selectOp(entry.op);
        }

        function renderHistory() {
            clearEl(historyBody);
            if (!history.length) {
                historyBody.appendChild(h('div', {
                    class: 'ex-history-empty air-muted'
                }, '暂无调用历史。执行操作后会记录操作名、端点、耗时与结果状态。'));
                return;
            }
            const list = h('div', { class: 'ex-history-list' });
            history.forEach(function (entry) {
                const btn = h('button', {
                    type: 'button', class: 'ex-history-item',
                    title: '点击回填并查看该操作'
                },
                    h('span', { class: 'ex-history-main' },
                        h('span', {
                            class: 'ex-history-dot ' + (entry.ok ? 'ok' : 'err')
                        }),
                        h('code', { class: 'ex-history-op' }, entry.op),
                        badgeEl(entry.side === 'admin' ? 'admin' : 'user',
                            entry.side === 'admin' ? 'accent' : 'info', 'ex')
                    ),
                    h('span', { class: 'ex-history-status' },
                        badgeEl(entry.ok ? '成功' : '失败',
                            entry.ok ? 'ok' : 'err', 'ex'),
                        entry.code
                            ? h('code', { class: 'ex-history-code' }, entry.code)
                            : null
                    ),
                    h('span', { class: 'ex-history-ms air-mono' },
                        fmtMs(entry.ms)),
                    h('span', { class: 'ex-history-time air-muted' },
                        fmtAgo(entry.ts))
                );
                btn.addEventListener('click', function () { historyClick(entry); });
                list.appendChild(btn);
            });
            historyBody.appendChild(list);
        }

        /* ---- 版本信息（可选快捷信息） ---- */
        async function loadVersionInfo() {
            if (disposed || !A || typeof A.apiVersion !== 'function') return;
            const sideAt = side;
            try {
                const v = await A.apiVersion(sideAt);
                if (disposed || sideAt !== side) return;
                versionInfo = v || null;
                renderVersionInfo();
            } catch (_) {
                if (disposed || sideAt !== side) return;
                versionInfo = null;
                renderVersionInfo();
            }
        }

        function renderVersionInfo() {
            clearEl(versionChips);
            if (!versionInfo || typeof versionInfo !== 'object') return;
            const v = versionInfo;
            if (v.version) {
                versionChips.appendChild(h('span', {
                    class: 'air-chip ex-version-chip'
                }, 'v' + String(v.version)));
            }
            if (typeof v.ops_visible === 'number' ||
                typeof v.ops_total === 'number') {
                versionChips.appendChild(h('span', {
                    class: 'air-chip ex-version-chip'
                }, '可见操作 ' + (v.ops_visible == null ? '?' : v.ops_visible) +
                    ' / ' + (v.ops_total == null ? '?' : v.ops_total)));
            }
            if (typeof v.state_version === 'number') {
                versionChips.appendChild(h('span', {
                    class: 'air-chip ex-version-chip'
                }, 'state v' + String(v.state_version)));
            }
            if (v.server) {
                versionChips.appendChild(h('span', {
                    class: 'air-chip ex-version-chip'
                }, String(v.server)));
            }
        }

        /* ---- 事件绑定 ---- */
        sideSelect.addEventListener('change', function () {
            side = sideSelect.value === 'admin' && canAdmin ? 'admin' : 'user';
            sideSelect.value = side;
            namespace = '';
            nsSelect.value = '';
            offset = 0;
            selectedOp = null;
            describeState = { loading: false, error: null, data: null };
            formProps = [];
            formValues = {};
            formTouched = {};
            rawArgs = '{}';
            formMode = 'form';
            formMsg = null;
            resultState = {
                status: 'idle', op: null, side: null, ms: null,
                result: undefined, error: null, ts: null
            };
            renderDetail();
            renderResult();
            loadList();
            loadVersionInfo();
        });

        function applySearch() {
            if (searchTimer) {
                clearTimeout(searchTimer);
                searchTimer = null;
            }
            query = queryInput.value;
            offset = 0;
            loadList();
        }
        queryInput.addEventListener('input', function () {
            if (searchTimer) clearTimeout(searchTimer);
            searchTimer = setTimeout(function () {
                searchTimer = null;
                query = queryInput.value;
                offset = 0;
                loadList();
            }, 280);
        });
        queryInput.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') {
                ev.preventDefault();
                applySearch();
            } else if (ev.key === 'Escape') {
                queryInput.value = '';
                applySearch();
            }
        });
        searchBtn.addEventListener('click', applySearch);
        nsSelect.addEventListener('change', function () {
            namespace = nsSelect.value;
            offset = 0;
            loadList();
        });
        mutSelect.addEventListener('change', function () {
            mutatingFilter = mutSelect.value;
            offset = 0;
            loadList();
        });
        refreshBtn.addEventListener('click', function () {
            loadList();
            loadVersionInfo();
        });
        prevBtn.addEventListener('click', function () {
            if (offset <= 0) return;
            offset = Math.max(0, offset - LIMIT);
            loadList();
        });
        nextBtn.addEventListener('click', function () {
            if (!listState.hasMore) return;
            offset += LIMIT;
            loadList();
        });

        registerCleanup(function () {
            disposed = true;
            if (searchTimer) {
                clearTimeout(searchTimer);
                searchTimer = null;
            }
        });

        /* ---- 首次渲染 ---- */
        renderDetail();
        renderResult();
        renderHistory();
        renderVersionInfo();
        loadList();
        loadVersionInfo();
    }

    /* ---------------- ops：运维观测 ---------------- */

    function normalizeReady(val) {
        if (val && typeof val === 'object' &&
            Object.prototype.hasOwnProperty.call(val, 'body')) {
            const status = typeof val.status === 'number'
                ? val.status
                : (val.ok ? 200 : 0);
            const body = val.body && typeof val.body === 'object' ? val.body : {};
            return {
                status: status,
                body: body,
                ok: val.ok !== undefined ? !!val.ok : status === 200
            };
        }
        if (val && typeof val === 'object') {
            const ready = val.ready === true;
            return { status: ready ? 200 : 503, body: val, ok: ready };
        }
        return { status: 0, body: {}, ok: false };
    }

    function kvList(rows) {
        const dl = h('dl', { class: 'ops-kv' });
        rows.forEach(function (pair) {
            dl.appendChild(h('dt', {}, String(pair[0])));
            dl.appendChild(h('dd', { class: pair[2] || '' }, String(pair[1])));
        });
        return dl;
    }

    function renderOps(container, ctx) {
        const D = window.AirDOM;
        const A = window.AirAPI;
        clearEl(container);

        let disposed = false;
        let timer = null;
        let inFlight = false;
        let loadSeq = 0;
        let autoRefresh = true;
        let lastUpdated = 0;
        let metricsFilter = '';
        let healthState = { loading: true, data: null, error: null };
        let readyState = { loading: true, data: null, error: null };
        let versionState = { loading: true, data: null, error: null };
        let metricsState = { loading: true, data: null, error: null };

        const root = h('div', { class: 'ops-view' });
        const pageHead = h('div', { class: 'air-page-head' },
            h('div', {},
                h('h1', { class: 'air-page-title' }, '运维观测'),
                h('p', { class: 'air-page-sub' },
                    '探针 /healthz · /readyz、版本 /version 与 Prometheus /metrics 的实时视图')
            )
        );

        const autoInput = h('input', {
            type: 'checkbox', class: 'form-check-input',
            id: 'ops-auto-refresh', role: 'switch'
        });
        autoInput.checked = autoRefresh;
        const autoWrap = h('div', { class: 'form-check form-switch ops-auto-switch' },
            autoInput,
            h('label', { class: 'form-check-label', for: 'ops-auto-refresh' },
                '自动刷新（5s）')
        );
        const refreshLabel = h('span', {}, '刷新');
        const refreshBtn = h('button', {
            type: 'button', class: 'btn btn-sm air-btn-ghost',
            title: '立即刷新', 'aria-label': '立即刷新'
        }, icon('refresh', 15), refreshLabel);
        const updatedEl = h('span', { class: 'ops-updated air-muted' }, '加载中…');
        const toolbar = h('div', { class: 'air-toolbar ops-toolbar' },
            autoWrap, refreshBtn, updatedEl);

        const healthBody = h('div', { class: 'ops-card-body' });
        const readyBody = h('div', { class: 'ops-card-body' });
        const versionBody = h('div', { class: 'ops-card-body' });

        function opsCard(title, iconName, endpoint, bodyEl) {
            return h('section', { class: 'air-panel ops-card' },
                h('div', { class: 'air-panel-head ops-card-head' },
                    titleRow(iconName, title, 'ops'),
                    h('code', { class: 'ops-endpoint' }, endpoint)
                ),
                h('div', { class: 'air-panel-body' }, bodyEl)
            );
        }

        const cards = h('div', { class: 'ops-grid' },
            opsCard('健康检查', 'activity', '/healthz', healthBody),
            opsCard('就绪状态', 'shield', '/readyz', readyBody),
            opsCard('版本信息', 'server', '/version', versionBody)
        );

        const filterInput = h('input', {
            type: 'search', class: 'form-control form-control-sm ops-filter',
            placeholder: '按指标名称过滤',
            'aria-label': '按指标名称过滤指标', autocomplete: 'off'
        });
        const metricsCount = h('span', {
            class: 'ops-metrics-count air-muted'
        }, '');
        const metricsError = h('div', { class: 'ops-metrics-error' });
        const metricsTableWrap = h('div', {
            class: 'ops-metrics-table-wrap table-responsive'
        });
        const metricsRawPre = h('pre', {
            class: 'ops-metrics-raw air-code air-mono'
        });
        const metricsRawDetails = h('details', { class: 'ops-raw' },
            h('summary', {}, '原始 Prometheus 文本'),
            metricsRawPre
        );
        const metricsPanel = h('section', {
            class: 'air-panel ops-metrics-panel'
        },
            h('div', { class: 'air-panel-head ops-metrics-head' },
                titleRow('chart', 'Prometheus 指标', 'ops'),
                h('div', { class: 'ops-metrics-tools' },
                    metricsCount, filterInput)
            ),
            h('div', { class: 'air-panel-body' },
                metricsError, metricsTableWrap, metricsRawDetails)
        );

        root.appendChild(pageHead);
        root.appendChild(toolbar);
        root.appendChild(cards);
        root.appendChild(metricsPanel);
        container.appendChild(root);

        function setRefreshing(on) {
            refreshBtn.disabled = !!on;
            refreshLabel.textContent = on ? '刷新中…' : '刷新';
        }

        function renderHealth() {
            clearEl(healthBody);
            if (healthState.loading) {
                healthBody.appendChild(loadingBlock('检查中…'));
                return;
            }
            if (healthState.error) {
                healthBody.appendChild(errorBlock(
                    healthState.error, function () { loadAll(true); },
                    '健康检查失败', 'ops'));
                return;
            }
            const d = healthState.data || {};
            const ok = d.ok === true || d.ok === 1;
            const draining = d.draining === true;
            healthBody.appendChild(h('div', { class: 'ops-status-row' },
                dotEl(ok ? (draining ? 'warn' : 'ok') : 'err'),
                h('span', { class: 'ops-status-text' },
                    ok ? (draining ? '存活（排空中）' : '存活') : '异常'),
                badgeEl(ok ? 'ok' : 'error', ok ? 'ok' : 'err', 'ops'),
                draining ? badgeEl('draining', 'warn', 'ops') : null
            ));
            healthBody.appendChild(kvList([
                ['ok', ok ? 'true' : 'false'],
                ['role', d.role != null ? String(d.role) : '—'],
                ['version', d.version != null ? String(d.version) : '—'],
                ['node_id', d.node_id != null ? String(d.node_id) : '—'],
                ['state_version', d.state_version != null
                    ? String(d.state_version) : '—'],
                ['draining', draining ? 'true' : 'false']
            ]));
        }

        function renderReady() {
            clearEl(readyBody);
            if (readyState.loading) {
                readyBody.appendChild(loadingBlock('检查中…'));
                return;
            }
            if (readyState.error) {
                readyBody.appendChild(errorBlock(
                    readyState.error, function () { loadAll(true); },
                    '就绪检查失败', 'ops'));
                return;
            }
            const r = normalizeReady(readyState.data);
            const body = r.body || {};
            const ready = body.ready === true ||
                (r.status === 200 && body.ready !== false);
            const reason = body.reason
                ? String(body.reason)
                : (ready ? '' : (body.draining ? 'draining' : 'not ready'));
            const status = r.status || (ready ? 200 : 503);
            readyBody.appendChild(h('div', { class: 'ops-status-row' },
                dotEl(ready ? 'ok' : 'err'),
                h('span', { class: 'ops-status-text' },
                    ready ? '就绪（ready）' : '未就绪（not ready）'),
                badgeEl('HTTP ' + status, ready ? 'ok' : 'err', 'ops'),
                reason
                    ? badgeEl('reason: ' + reason,
                        reason === 'draining' ? 'warn' : 'err', 'ops')
                    : null
            ));
            readyBody.appendChild(kvList([
                ['ready', ready ? 'true' : 'false'],
                ['reason', reason || '—'],
                ['state_version', body.state_version != null
                    ? String(body.state_version) : '—'],
                ['draining', body.draining === undefined
                    ? (reason === 'draining' ? 'true' : 'false')
                    : (body.draining ? 'true' : 'false')]
            ]));
            if (!ready) {
                readyBody.appendChild(h('div', { class: 'ops-note' },
                    icon('info', 14),
                    h('span', {}, '503 表示节点暂不接收新流量（reason=' +
                        (reason || 'unknown') + '）；探针与静态 UI 仍可访问。')
                ));
            }
        }

        function renderVersionCard() {
            clearEl(versionBody);
            if (versionState.loading) {
                versionBody.appendChild(loadingBlock('读取中…'));
                return;
            }
            if (versionState.error) {
                versionBody.appendChild(errorBlock(
                    versionState.error, function () { loadAll(true); },
                    '版本信息加载失败', 'ops'));
                return;
            }
            const d = versionState.data || {};
            const started = d.started_ms != null
                ? fmtTime(d.started_ms) + ' · ' + fmtAgo(d.started_ms)
                : '—';
            versionBody.appendChild(kvList([
                ['name', d.name != null ? String(d.name) : '—'],
                ['version', d.version != null ? String(d.version) : '—'],
                ['role', d.role != null ? String(d.role) : '—'],
                ['node_id', d.node_id != null ? String(d.node_id) : '—'],
                ['pid', d.pid != null ? String(d.pid) : '—'],
                ['workers', d.workers != null ? String(d.workers) : '—'],
                ['started_ms', started],
                ['state_version', d.state_version != null
                    ? String(d.state_version) : '—']
            ]));
        }

        function renderMetricsTable() {
            clearEl(metricsTableWrap);
            const data = metricsState.data;
            if (!data) {
                metricsCount.textContent = '';
                if (metricsState.loading) {
                    metricsTableWrap.appendChild(loadingBlock('加载指标…'));
                } else {
                    metricsTableWrap.appendChild(emptyState({
                        icon: 'chart', title: '暂无指标',
                        text: '/metrics 暂未返回可解析的指标行。'
                    }));
                }
                return;
            }
            const rows = Array.isArray(data.rows) ? data.rows : [];
            const q = metricsFilter.trim().toLowerCase();
            const filtered = q ? rows.filter(function (row) {
                return String((row && row.name) || '').toLowerCase()
                    .indexOf(q) >= 0;
            }) : rows;
            metricsCount.textContent = filtered.length + ' / ' + rows.length + ' 条';
            if (!rows.length) {
                metricsTableWrap.appendChild(emptyState({
                    icon: 'chart', title: '没有指标',
                    text: '服务返回了空的指标集合。'
                }));
                return;
            }
            if (!filtered.length) {
                metricsTableWrap.appendChild(emptyState({
                    icon: 'search', title: '没有匹配的指标',
                    text: '调整过滤关键词后重试。'
                }));
                return;
            }
            const tbody = h('tbody', {}, ...filtered.map(function (row) {
                return h('tr', {},
                    h('td', {}, h('code', { class: 'ops-metric-name' },
                        String((row && row.name) || '—'))),
                    h('td', {}, h('span', { class: 'ops-labels air-mono' },
                        formatLabels(row && row.labels) || '—')),
                    h('td', { class: 'text-end' },
                        h('span', { class: 'ops-metric-value air-mono' },
                            formatMetricValue(row && row.value))),
                    h('td', { class: 'ops-metric-help air-muted' },
                        row && row.help != null && row.help !== ''
                            ? String(row.help) : '—'),
                    h('td', {}, row && row.type
                        ? badgeEl(String(row.type), 'muted', 'ops')
                        : h('span', { class: 'air-muted' }, '—'))
                );
            }));
            const table = h('table', {
                class: 'table table-sm align-middle air-table ops-metrics-table'
            },
                h('thead', {}, h('tr', {},
                    h('th', { scope: 'col' }, '名称'),
                    h('th', { scope: 'col' }, '标签'),
                    h('th', { scope: 'col', class: 'text-end' }, '值'),
                    h('th', { scope: 'col' }, '帮助'),
                    h('th', { scope: 'col' }, '类型')
                )),
                tbody
            );
            metricsTableWrap.appendChild(table);
        }

        function renderMetrics() {
            clearEl(metricsError);
            if (metricsState.error) {
                metricsError.appendChild(errorBlock(
                    metricsState.error, function () { loadAll(true); },
                    '指标加载失败', 'ops'));
            }
            const data = metricsState.data;
            if (data && typeof data.text === 'string') {
                metricsRawPre.textContent = data.text;
            } else if (metricsState.loading) {
                metricsRawPre.textContent = '加载中…';
            } else {
                metricsRawPre.textContent = '（无原始文本）';
            }
            renderMetricsTable();
        }

        function safeCall(fn) {
            return Promise.resolve().then(fn);
        }

        async function loadAll(manual) {
            if (disposed) return;
            if (inFlight) {
                if (manual) toast('正在刷新中…', 'info');
                return;
            }
            inFlight = true;
            const seq = ++loadSeq;
            setRefreshing(true);
            let results = [];
            try {
                results = await Promise.allSettled([
                    safeCall(function () { return A.health(); }),
                    safeCall(function () { return A.ready(); }),
                    safeCall(function () { return A.version(); }),
                    safeCall(function () { return A.metrics(); })
                ]);
            } catch (_) {
                results = [];
            }
            if (disposed || seq !== loadSeq) return;
            inFlight = false;
            setRefreshing(false);
            const hRes = results[0] || { status: 'rejected', reason: new Error('未返回') };
            const rRes = results[1] || { status: 'rejected', reason: new Error('未返回') };
            const vRes = results[2] || { status: 'rejected', reason: new Error('未返回') };
            const mRes = results[3] || { status: 'rejected', reason: new Error('未返回') };

            if (hRes.status === 'fulfilled') {
                healthState = { loading: false, data: hRes.value || {}, error: null };
            } else {
                healthState = { loading: false, data: null, error: hRes.reason };
            }
            if (rRes.status === 'fulfilled') {
                readyState = { loading: false, data: rRes.value, error: null };
            } else {
                readyState = { loading: false, data: null, error: rRes.reason };
            }
            if (vRes.status === 'fulfilled') {
                versionState = {
                    loading: false, data: vRes.value || {}, error: null
                };
            } else {
                versionState = { loading: false, data: null, error: vRes.reason };
            }
            if (mRes.status === 'fulfilled') {
                metricsState = {
                    loading: false, data: mRes.value || null, error: null
                };
            } else {
                metricsState = {
                    loading: false, data: metricsState.data, error: mRes.reason
                };
            }
            lastUpdated = Date.now();
            updatedEl.textContent = '更新于 ' + fmtTime(lastUpdated);
            renderHealth();
            renderReady();
            renderVersionCard();
            renderMetrics();
        }

        function stopTimer() {
            if (timer !== null) {
                clearInterval(timer);
                timer = null;
            }
        }

        function startTimer() {
            stopTimer();
            timer = setInterval(function () {
                if (!disposed) loadAll(false);
            }, 5000);
        }

        autoInput.addEventListener('change', function () {
            autoRefresh = !!autoInput.checked;
            if (autoRefresh) {
                startTimer();
                loadAll(false);
            } else {
                stopTimer();
            }
        });
        refreshBtn.addEventListener('click', function () { loadAll(true); });
        filterInput.addEventListener('input', function () {
            metricsFilter = filterInput.value;
            renderMetricsTable();
        });

        registerCleanup(function () {
            disposed = true;
            stopTimer();
        });

        renderHealth();
        renderReady();
        renderVersionCard();
        renderMetrics();
        loadAll(false);
        if (autoRefresh) startTimer();
    }

    /* ---------------- 注册两个视图 ---------------- */

    const Air = window.Air;
    if (Air && typeof Air.registerView === 'function') {
        Air.registerView('explorer', {
            title: 'MCP 浏览器',
            icon: 'terminal',
            group: '工具',
            minRole: 'user',
            nav: true,
            render: renderExplorer
        });
        Air.registerView('ops', {
            title: '运维观测',
            icon: 'activity',
            group: '系统',
            minRole: 'user',
            nav: true,
            render: renderOps
        });
    }
})();
