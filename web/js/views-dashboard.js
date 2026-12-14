/*
 * airouter web console — 总览视图（dashboard）
 * 展示 /healthz /readyz /version /metrics 与 MCP api.version；
 * 每 5s 自动刷新，用 requests_total 增量计算 RPS 并画 SVG sparkline。
 */
(function () {
    'use strict';

    var SVG_NS = 'http://www.w3.org/2000/svg';

    function D() {
        return window.AirDOM || {};
    }

    function h(tag, attrs) {
        var dom = D();
        var rest = Array.prototype.slice.call(arguments, 2);
        if (typeof dom.h === 'function') {
            return dom.h.apply(null, [tag, attrs].concat(rest));
        }
        var el = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                if (k === 'class') {
                    el.className = attrs[k];
                } else if (k === 'text') {
                    el.textContent = attrs[k];
                } else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') {
                    el.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
                } else if (attrs[k] !== undefined && attrs[k] !== null) {
                    el.setAttribute(k, attrs[k]);
                }
            });
        }
        rest.forEach(function (child) {
            if (child === undefined || child === null || child === false) {
                return;
            }
            if (typeof child === 'string' || typeof child === 'number') {
                el.appendChild(document.createTextNode(String(child)));
            } else {
                el.appendChild(child);
            }
        });
        return el;
    }

    function clearEl(el) {
        if (!el) {
            return;
        }
        var dom = D();
        if (typeof dom.clear === 'function') {
            dom.clear(el);
            return;
        }
        while (el.firstChild) {
            el.removeChild(el.firstChild);
        }
    }

    function icon(name, size) {
        var dom = D();
        if (typeof dom.icon === 'function') {
            try {
                return dom.icon(name, size || 18);
            } catch (e) { /* fallback */ }
        }
        return h('span', { 'aria-hidden': 'true' }, '');
    }

    function alertBox(text, variant, title) {
        var dom = D();
        if (typeof dom.alertBox === 'function') {
            try {
                return dom.alertBox(text, variant || 'info', title || '');
            } catch (e) { /* fallback */ }
        }
        return h('div', { class: 'alert alert-' + (variant || 'info'), role: 'alert' },
            title ? h('strong', {}, title + ' ') : null,
            String(text || '')
        );
    }

    function emptyState(opts) {
        var dom = D();
        if (typeof dom.emptyState === 'function') {
            try {
                return dom.emptyState(opts || {});
            } catch (e) { /* fallback */ }
        }
        return h('div', { class: 'air-empty p-3 text-center' },
            h('div', { class: 'air-empty-title' }, (opts && opts.title) || '暂无数据'),
            h('p', { class: 'air-muted mb-0' }, (opts && opts.text) || '')
        );
    }

    function badge(text, variant) {
        var dom = D();
        if (typeof dom.badge === 'function') {
            try {
                return dom.badge(text, variant || 'accent');
            } catch (e) { /* fallback */ }
        }
        return h('span', { class: 'air-badge ' + (variant || 'accent') }, String(text || ''));
    }

    function fmtNum(n) {
        var dom = D();
        if (typeof dom.fmtNum === 'function') {
            try {
                return dom.fmtNum(n);
            } catch (e) { /* fallback */ }
        }
        if (n === undefined || n === null || isNaN(Number(n))) {
            return '—';
        }
        return Number(n).toLocaleString();
    }

    function fmtTime(ms) {
        var dom = D();
        if (typeof dom.fmtTime === 'function') {
            try {
                return dom.fmtTime(ms);
            } catch (e) { /* fallback */ }
        }
        try {
            return new Date(ms).toLocaleTimeString();
        } catch (e) {
            return '—';
        }
    }

    function fmtDuration(ms) {
        var dom = D();
        if (typeof dom.fmtDuration === 'function') {
            try {
                return dom.fmtDuration(ms);
            } catch (e) { /* fallback */ }
        }
        var s = Math.max(0, Math.floor(Number(ms || 0) / 1000));
        var d = Math.floor(s / 86400);
        var hh = Math.floor((s % 86400) / 3600);
        var mm = Math.floor((s % 3600) / 60);
        var ss = s % 60;
        if (d > 0) {
            return d + 'd ' + hh + 'h ' + mm + 'm';
        }
        if (hh > 0) {
            return hh + 'h ' + mm + 'm ' + ss + 's';
        }
        if (mm > 0) {
            return mm + 'm ' + ss + 's';
        }
        return ss + 's';
    }

    function fmtRps(v) {
        if (typeof v !== 'number' || !isFinite(v)) {
            return '—';
        }
        if (v >= 1000) {
            return v.toFixed(0);
        }
        if (v >= 100) {
            return v.toFixed(1);
        }
        return v.toFixed(2);
    }

    function errText(err) {
        if (!err) {
            return '未知错误';
        }
        if (err.code && err.message) {
            return String(err.code) + ': ' + String(err.message);
        }
        return err.message ? String(err.message) : String(err);
    }

    function toast(msg, type, title) {
        var dom = D();
        if (typeof dom.toast === 'function') {
            try {
                dom.toast(msg, type || 'error', title || '');
            } catch (e) { /* ignore */ }
        }
    }

    function kv(label, value) {
        var valNode;
        if (value === undefined || value === null || value === '') {
            valNode = h('span', { class: 'air-mono small text-end air-muted' }, '—');
        } else if (typeof value === 'string' || typeof value === 'number') {
            valNode = h('span', { class: 'air-mono small text-end' }, String(value));
        } else {
            valNode = h('span', { class: 'small text-end' }, value);
        }
        return h('div', { class: 'air-kv-row d-flex justify-content-between align-items-start gap-2 py-1' },
            h('span', { class: 'air-muted small' }, label),
            valNode
        );
    }

    function kpiCard(refs, key, label, iconName, hintText) {
        var valueEl = h('div', { class: 'air-stat-value air-mono', 'data-kpi': key }, '—');
        var hintEl = h('div', { class: 'air-stat-hint', 'data-kpi-hint': key }, hintText || '');
        refs[key] = { value: valueEl, hint: hintEl };
        return h('div', { class: 'air-card air-stat' },
            h('div', { class: 'air-stat-icon' }, icon(iconName, 20)),
            h('div', { class: 'air-stat-label' }, label),
            valueEl,
            hintEl
        );
    }

    function statusCard(refs, key, title, iconName) {
        var body = h('div', { class: 'air-panel-body', 'data-status-body': key },
            h('div', { class: 'air-muted small' }, '加载中…'));
        refs[key] = body;
        return h('div', { class: 'air-panel' },
            h('div', { class: 'air-panel-head' },
                h('div', { class: 'air-panel-title' }, icon(iconName, 16), h('span', {}, ' ' + title))
            ),
            body
        );
    }

    function render(container, ctx) {
        clearEl(container);

        var refs = {};
        var statusRefs = {};
        var disposed = false;
        var busy = false;
        var timer = null;
        var lastSample = null;
        var rpsPoints = [];
        var currentRps = null;
        var isAdmin = window.Air.can('admin');
        var side = isAdmin ? 'admin' : 'user';

        var lastUpdatedEl = h('span', { class: 'air-muted small air-mono', 'data-last-updated': '' }, '最后更新 —');
        var refreshBtn = h('button', {
            type: 'button',
            class: 'btn air-btn-ghost',
            title: '立即刷新'
        }, icon('refresh', 16), h('span', {}, ' 刷新'));
        refreshBtn.addEventListener('click', function () {
            load(true);
        });

        var head = h('div', { class: 'air-page-head' },
            h('div', {},
                h('h1', { class: 'air-page-title' }, '总览'),
                h('p', { class: 'air-page-sub' }, '节点健康、实时指标与控制面状态')
            ),
            h('div', { class: 'air-toolbar' }, lastUpdatedEl, refreshBtn)
        );

        var kpiGrid = h('div', { class: 'air-kpi-grid' },
            kpiCard(refs, 'requests_total', '请求总数', 'activity', 'RPS —'),
            kpiCard(refs, 'inflight', '在飞请求', 'zap', '并发处理中'),
            kpiCard(refs, 'conns', '活跃连接', 'link', '当前连接数'),
            kpiCard(refs, 'workers', 'Worker 数', 'cpu', '协程调度线程'),
            kpiCard(refs, 'uptime', '运行时间', 'clock', '进程启动至今'),
            kpiCard(refs, 'state_version', '状态版本', 'layers', 'state_reload_total —')
        );

        var healthCard = statusCard(statusRefs, 'health', '存活探针 /healthz', 'shield');
        var readyCard = statusCard(statusRefs, 'ready', '就绪探针 /readyz', 'check');
        var versionCard = statusCard(statusRefs, 'version', '版本 /version', 'info');
        var apiVerCard = statusCard(statusRefs, 'api', '控制面 api.version', 'terminal');

        var statusGrid = h('div', { class: 'row g-3 mt-1' },
            h('div', { class: 'col-12 col-md-6 col-xxl-3' }, healthCard),
            h('div', { class: 'col-12 col-md-6 col-xxl-3' }, readyCard),
            h('div', { class: 'col-12 col-md-6 col-xxl-3' }, versionCard),
            h('div', { class: 'col-12 col-md-6 col-xxl-3' }, apiVerCard)
        );

        var rpsValueEl = h('span', { class: 'air-mono h5 mb-0', 'data-rps': '' }, '—');
        var rpsHintEl = h('span', { class: 'air-muted small', 'data-rps-hint': '' }, '等待采样…');
        var svgWrap = h('div', { class: 'air-sparkline-wrap', 'data-sparkline': '' });
        var chipsWrap = h('div', { class: 'd-flex flex-wrap gap-2 mt-2' });
        var chipRefs = {};
        ['airouter_up', 'airouter_ready', 'airouter_draining', 'airouter_state_reload_total'].forEach(function (name) {
            var chip = h('span', { class: 'air-chip air-mono small' }, name + ' —');
            chipRefs[name] = chip;
            chipsWrap.appendChild(chip);
        });
        var chartPanel = h('div', { class: 'air-panel h-100' },
            h('div', { class: 'air-panel-head d-flex align-items-center justify-content-between' },
                h('div', { class: 'air-panel-title' }, icon('activity', 16), h('span', {}, ' RPS 趋势')),
                h('div', { class: 'd-flex align-items-baseline gap-2' },
                    rpsValueEl,
                    h('span', { class: 'air-muted small' }, 'req/s')
                )
            ),
            h('div', { class: 'air-panel-body' },
                svgWrap,
                rpsHintEl,
                chipsWrap
            )
        );

        var actions = [
            { label: 'Playground', icon: 'chat', href: '#/playground' },
            { label: 'API Keys', icon: 'key', href: '#/keys' },
            { label: 'MCP Explorer', icon: 'terminal', href: '#/explorer' },
            { label: '个人资料', icon: 'user', href: '#/profile' }
        ];
        if (isAdmin) {
            actions.push({ label: '管理后台', icon: 'shield', href: '#/admin/users' });
        }
        var actionWrap = h('div', { class: 'd-flex flex-wrap gap-2' });
        actions.forEach(function (item) {
            actionWrap.appendChild(h('a', {
                class: 'btn air-btn-ghost btn-sm',
                href: item.href
            }, icon(item.icon, 14), h('span', {}, ' ' + item.label)));
        });
        var adminLinks = null;
        if (isAdmin) {
            adminLinks = h('div', { class: 'd-flex flex-wrap gap-2 mt-3' },
                h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/users' }, icon('users', 14), h('span', {}, ' 用户')),
                h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/providers' }, icon('server', 14), h('span', {}, ' 供应商')),
                h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/models' }, icon('cube', 14), h('span', {}, ' 模型')),
                h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/audit' }, icon('logs', 14), h('span', {}, ' 审计')),
                h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/observability' }, icon('cpu', 14), h('span', {}, ' 观测'))
            );
        }
        var quickPanel = h('div', { class: 'air-panel h-100' },
            h('div', { class: 'air-panel-head' },
                h('div', { class: 'air-panel-title' }, icon('zap', 16), h('span', {}, ' 快捷操作'))
            ),
            h('div', { class: 'air-panel-body' }, actionWrap, adminLinks)
        );

        var overviewRow = h('div', { class: 'row g-3 mt-1' },
            h('div', { class: 'col-12 col-xl-8' }, chartPanel),
            h('div', { class: 'col-12 col-xl-4' }, quickPanel)
        );

        var auditBodyEl = null;
        var auditPanel = null;
        if (isAdmin) {
            auditBodyEl = h('tbody', {},
                h('tr', {}, h('td', { colspan: '5', class: 'air-muted' }, '加载中…')));
            auditPanel = h('div', { class: 'air-panel mt-3' },
                h('div', { class: 'air-panel-head d-flex align-items-center justify-content-between' },
                    h('div', { class: 'air-panel-title' }, icon('logs', 16), h('span', {}, ' 最近审计')),
                    h('a', { class: 'btn air-btn-ghost btn-sm', href: '#/admin/audit' }, '查看全部')
                ),
                h('div', { class: 'air-panel-body p-0' },
                    h('div', { class: 'table-responsive' },
                        h('table', { class: 'table air-table align-middle mb-0' },
                            h('thead', {},
                                h('tr', {},
                                    h('th', {}, '时间'),
                                    h('th', {}, '操作者'),
                                    h('th', {}, '动作'),
                                    h('th', {}, '目标'),
                                    h('th', {}, '详情')
                                )
                            ),
                            auditBodyEl
                        )
                    )
                )
            );
        }

        var page = h('div', { class: 'air-dashboard' },
            head,
            kpiGrid,
            statusGrid,
            overviewRow
        );
        if (auditPanel) {
            page.appendChild(auditPanel);
        }
        container.appendChild(page);

        window.Air.onLeave(function () {
            disposed = true;
            if (timer) {
                window.clearInterval(timer);
                timer = null;
            }
        });

        function setKpi(key, value, hint) {
            var r = refs[key];
            if (!r) {
                return;
            }
            r.value.textContent = value === undefined || value === null ? '—' : String(value);
            if (hint !== undefined) {
                r.hint.textContent = hint;
            }
        }

        function renderHealth(data, err) {
            var body = statusRefs.health;
            clearEl(body);
            if (err) {
                body.appendChild(alertBox('不可用：' + errText(err), 'warn', '/healthz'));
                return;
            }
            data = data && typeof data === 'object' ? data : {};
            body.appendChild(kv('ok', badge(data.ok ? '正常' : '异常', data.ok ? 'ok' : 'err')));
            body.appendChild(kv('role', data.role));
            body.appendChild(kv('version', data.version));
            body.appendChild(kv('node_id', data.node_id));
            body.appendChild(kv('state_version', data.state_version));
            body.appendChild(kv('draining', badge(data.draining ? '排空中' : '否',
                data.draining ? 'warn' : 'ok')));
        }

        function renderReady(res, err) {
            var body = statusRefs.ready;
            clearEl(body);
            if (err) {
                body.appendChild(alertBox('不可用：' + errText(err), 'warn', '/readyz'));
                return;
            }
            res = res || {};
            var b = res.body && typeof res.body === 'object' ? res.body : {};
            var ok = !!res.ok;
            var variant = ok ? 'ok' : (res.status === 503 ? 'warn' : 'err');
            var label = ok ? '就绪' : (res.status === 503 ? '未就绪' : '异常');
            body.appendChild(kv('状态', badge(label + ' · HTTP ' + res.status, variant)));
            body.appendChild(kv('ready', b.ready === undefined ? undefined : (b.ready ? 'true' : 'false')));
            body.appendChild(kv('reason', b.reason || (ok ? '—' : '未知')));
            body.appendChild(kv('state_version', b.state_version));
            body.appendChild(kv('draining', b.draining === undefined ? undefined : (b.draining ? 'true' : 'false')));
        }

        function renderVersion(data, err) {
            var body = statusRefs.version;
            clearEl(body);
            if (err) {
                body.appendChild(alertBox('不可用：' + errText(err), 'warn', '/version'));
                return;
            }
            data = data && typeof data === 'object' ? data : {};
            var started = typeof data.started_ms === 'number' ? data.started_ms : null;
            var uptime = started ? fmtDuration(Date.now() - started) : undefined;
            body.appendChild(kv('name / version', (data.name || '—') + ' ' + (data.version || '')));
            body.appendChild(kv('role', data.role));
            body.appendChild(kv('node_id', data.node_id));
            body.appendChild(kv('pid', data.pid));
            body.appendChild(kv('workers', data.workers));
            body.appendChild(kv('started_ms', started ? fmtTime(started) + ' · 运行 ' + uptime : undefined));
            body.appendChild(kv('state_version', data.state_version));
        }

        function renderApiVersion(data, err) {
            var body = statusRefs.api;
            clearEl(body);
            if (err) {
                var code = err.code ? String(err.code) : '';
                if (code === 'UNSUP') {
                    body.appendChild(alertBox('未实现：' + err.message, 'warn', 'api.version'));
                } else {
                    body.appendChild(alertBox('不可用：' + errText(err), 'warn', 'api.version'));
                }
                return;
            }
            data = data && typeof data === 'object' ? data : {};
            body.appendChild(kv('server', data.server));
            body.appendChild(kv('version', data.version));
            body.appendChild(kv('ops_total', data.ops_total));
            body.appendChild(kv('ops_visible', data.ops_visible));
            body.appendChild(kv('state_version', data.state_version));
        }

        function drawSparkline() {
            clearEl(svgWrap);
            if (!rpsPoints.length) {
                svgWrap.appendChild(h('div', { class: 'air-muted small py-3' }, '暂无趋势数据'));
                return;
            }
            var W = 300;
            var H = 72;
            var pad = 4;
            var max = Math.max.apply(null, rpsPoints);
            if (!isFinite(max) || max <= 0) {
                max = 1;
            }
            var pts = [];
            for (var i = 0; i < rpsPoints.length; i++) {
                var x = rpsPoints.length === 1
                    ? W / 2
                    : (i / (rpsPoints.length - 1)) * (W - 2 * pad) + pad;
                var y = H - pad - (Math.max(0, rpsPoints[i]) / max) * (H - 2 * pad);
                pts.push(x.toFixed(1) + ',' + y.toFixed(1));
            }
            var svg = document.createElementNS(SVG_NS, 'svg');
            svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
            svg.setAttribute('preserveAspectRatio', 'none');
            svg.setAttribute('role', 'img');
            svg.setAttribute('aria-label', 'RPS 趋势');
            svg.style.width = '100%';
            svg.style.height = '72px';
            svg.style.display = 'block';
            [0.25, 0.5, 0.75].forEach(function (frac) {
                var gy = pad + frac * (H - 2 * pad);
                var line = document.createElementNS(SVG_NS, 'line');
                line.setAttribute('x1', String(pad));
                line.setAttribute('x2', String(W - pad));
                line.setAttribute('y1', gy.toFixed(1));
                line.setAttribute('y2', gy.toFixed(1));
                line.setAttribute('stroke', 'rgba(56,189,248,.14)');
                line.setAttribute('stroke-width', '1');
                svg.appendChild(line);
            });
            if (pts.length > 1) {
                var lastX = pts[pts.length - 1].split(',')[0];
                var area = document.createElementNS(SVG_NS, 'polygon');
                area.setAttribute('fill', 'rgba(34,211,238,.12)');
                area.setAttribute('points', pad + ',' + (H - pad) + ' ' + pts.join(' ')
                    + ' ' + lastX + ',' + (H - pad));
                svg.appendChild(area);
                var poly = document.createElementNS(SVG_NS, 'polyline');
                poly.setAttribute('fill', 'none');
                poly.setAttribute('stroke', '#22d3ee');
                poly.setAttribute('stroke-width', '2');
                poly.setAttribute('stroke-linejoin', 'round');
                poly.setAttribute('stroke-linecap', 'round');
                poly.setAttribute('points', pts.join(' '));
                svg.appendChild(poly);
            }
            var lastPt = pts[pts.length - 1].split(',');
            var dot = document.createElementNS(SVG_NS, 'circle');
            dot.setAttribute('cx', lastPt[0]);
            dot.setAttribute('cy', lastPt[1]);
            dot.setAttribute('r', '2.5');
            dot.setAttribute('fill', '#22d3ee');
            svg.appendChild(dot);
            svgWrap.appendChild(svg);
        }

        function renderMetrics(m, err) {
            if (err) {
                setKpi('requests_total', '—', '指标不可用');
                setKpi('inflight', '—', '指标不可用');
                setKpi('conns', '—', '指标不可用');
                setKpi('workers', '—', '指标不可用');
                setKpi('uptime', '—', '指标不可用');
                setKpi('state_version', '—', '指标不可用');
                rpsHintEl.textContent = '指标不可用：' + errText(err);
                return;
            }
            m = m || {};
            var byName = m.byName instanceof Map ? m.byName : new Map();
            function num(name) {
                var v = byName.get(name);
                return typeof v === 'number' && isFinite(v) ? v : null;
            }
            var reqTotal = num('airouter_requests_total');
            var inflight = num('airouter_inflight');
            var conns = num('airouter_conns');
            var workers = num('airouter_workers');
            var uptimeS = num('airouter_uptime_seconds');
            var stateVer = num('airouter_state_version');
            var reloads = num('airouter_state_reload_total');

            setKpi('requests_total', reqTotal === null ? '—' : fmtNum(reqTotal),
                currentRps === null ? 'RPS —' : 'RPS ' + fmtRps(currentRps));
            setKpi('inflight', inflight === null ? '—' : fmtNum(inflight));
            setKpi('conns', conns === null ? '—' : fmtNum(conns));
            setKpi('workers', workers === null ? '—' : fmtNum(workers));
            setKpi('uptime', uptimeS === null ? '—' : fmtDuration(uptimeS * 1000));
            setKpi('state_version', stateVer === null ? '—' : fmtNum(stateVer),
                reloads === null ? 'state_reload_total —' : 'state_reload_total ' + fmtNum(reloads));

            ['airouter_up', 'airouter_ready', 'airouter_draining', 'airouter_state_reload_total'].forEach(function (name) {
                var v = num(name);
                if (chipRefs[name]) {
                    chipRefs[name].textContent = name + ' ' + (v === null ? '—' : String(v));
                }
            });

            if (reqTotal !== null) {
                var now = (window.performance && typeof performance.now === 'function')
                    ? performance.now() : Date.now();
                if (lastSample && now > lastSample.t) {
                    var dt = (now - lastSample.t) / 1000;
                    var dv = reqTotal - lastSample.value;
                    var rps = dt > 0 ? Math.max(0, dv / dt) : 0;
                    rpsPoints.push(rps);
                    if (rpsPoints.length > 30) {
                        rpsPoints.shift();
                    }
                    currentRps = rps;
                    drawSparkline();
                    rpsValueEl.textContent = fmtRps(rps);
                    var max = Math.max.apply(null, rpsPoints);
                    rpsHintEl.textContent = '最近 ' + rpsPoints.length + ' 个采样 · 峰值 '
                        + fmtRps(max) + ' req/s';
                    setKpi('requests_total', fmtNum(reqTotal), 'RPS ' + fmtRps(rps));
                } else if (!lastSample) {
                    rpsPoints.push(0);
                    currentRps = 0;
                    drawSparkline();
                    rpsValueEl.textContent = '0.00';
                    rpsHintEl.textContent = '已取首个采样，等待下次刷新计算 RPS…';
                }
                lastSample = { t: now, value: reqTotal };
            } else {
                rpsHintEl.textContent = '未找到 airouter_requests_total 指标';
            }
        }

        function renderAudit(rows, err) {
            if (!auditBodyEl) {
                return;
            }
            clearEl(auditBodyEl);
            if (err) {
                var code = err.code ? String(err.code) : '';
                var title = code === 'UNSUP' ? '未实现' : '审计不可用';
                var text = code === 'UNSUP'
                    ? '后端尚未实现该操作（UNSUP）。'
                    : errText(err);
                var tr = h('tr', {},
                    h('td', { colspan: '5' },
                        emptyState({ icon: 'logs', title: title, text: text })));
                auditBodyEl.appendChild(tr);
                return;
            }
            var list = Array.isArray(rows) ? rows : [];
            if (!list.length) {
                auditBodyEl.appendChild(h('tr', {},
                    h('td', { colspan: '5' },
                        emptyState({ icon: 'logs', title: '暂无审计记录', text: '写操作发生后会出现在这里。' }))));
                return;
            }
            list.slice(0, 8).forEach(function (r) {
                r = r && typeof r === 'object' ? r : {};
                var detail = r.detail === undefined || r.detail === null ? '' : String(r.detail);
                var detailShort = detail.length > 80 ? detail.slice(0, 80) + '…' : detail;
                auditBodyEl.appendChild(h('tr', {},
                    h('td', { class: 'air-mono small text-nowrap' }, r.ts ? fmtTime(r.ts) : '—'),
                    h('td', { class: 'small' }, r.actor || '—'),
                    h('td', { class: 'air-mono small' }, r.action || '—'),
                    h('td', { class: 'small' }, r.target || '—'),
                    h('td', { class: 'small air-muted', title: detail }, detailShort || '—')
                ));
            });
        }

        async function load(manual) {
            if (disposed || busy) {
                return;
            }
            busy = true;
            if (manual) {
                refreshBtn.disabled = true;
            }
            var tasks = [
                window.AirAPI.health(),
                window.AirAPI.ready(),
                window.AirAPI.version(),
                window.AirAPI.metrics(),
                window.AirAPI.apiVersion(side)
            ];
            if (isAdmin) {
                tasks.push(window.AirAPI.callOp('admin.audit.list', { limit: 8 }));
            }
            var results;
            try {
                results = await Promise.allSettled(tasks);
            } catch (e) {
                results = [];
            }
            if (disposed) {
                busy = false;
                return;
            }
            var errors = [];
            var anyOk = false;
            var now = Date.now();

            if (results[0] && results[0].status === 'fulfilled') {
                anyOk = true;
                renderHealth(results[0].value, null);
            } else {
                var e0 = results[0] ? results[0].reason : new Error('无响应');
                errors.push(e0);
                renderHealth(null, e0);
            }
            if (results[1] && results[1].status === 'fulfilled') {
                anyOk = true;
                renderReady(results[1].value, null);
            } else {
                var e1 = results[1] ? results[1].reason : new Error('无响应');
                errors.push(e1);
                renderReady(null, e1);
            }
            if (results[2] && results[2].status === 'fulfilled') {
                anyOk = true;
                renderVersion(results[2].value, null);
            } else {
                var e2 = results[2] ? results[2].reason : new Error('无响应');
                errors.push(e2);
                renderVersion(null, e2);
            }
            if (results[3] && results[3].status === 'fulfilled') {
                anyOk = true;
                renderMetrics(results[3].value, null);
            } else {
                var e3 = results[3] ? results[3].reason : new Error('无响应');
                errors.push(e3);
                renderMetrics(null, e3);
            }
            if (results[4] && results[4].status === 'fulfilled') {
                anyOk = true;
                renderApiVersion(results[4].value, null);
            } else {
                var e4 = results[4] ? results[4].reason : new Error('无响应');
                errors.push(e4);
                renderApiVersion(null, e4);
            }
            if (isAdmin) {
                if (results[5] && results[5].status === 'fulfilled') {
                    renderAudit(results[5].value, null);
                } else {
                    var e5 = results[5] ? results[5].reason : new Error('无响应');
                    renderAudit(null, e5);
                }
            }
            if (anyOk) {
                lastUpdatedEl.textContent = '最后更新 ' + fmtTime(now);
            } else {
                lastUpdatedEl.textContent = '自动刷新失败 ' + fmtTime(now);
            }
            if (manual && errors.length) {
                toast('刷新失败：' + errText(errors[0]), 'error', '总览');
            }
            refreshBtn.disabled = false;
            busy = false;
        }

        load(false);
        timer = window.setInterval(function () {
            load(false);
        }, 5000);
    }

    window.Air.registerView('dashboard', {
        title: '总览',
        icon: 'activity',
        group: '概览',
        minRole: 'user',
        render: render
    });
})();
