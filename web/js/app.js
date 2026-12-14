/*
 * airouter web console — app shell, hash router, session glue (window.Air)
 * 负责：视图注册、角色可见性、hash 路由、侧栏/顶栏外壳、登录态失效处理。
 * 不写业务视图逻辑，不发业务请求（节点状态点除外）。
 */
(function () {
    'use strict';

    var roleRank = { user: 1, admin: 2, superadmin: 3 };
    var views = {};
    var leaveHandlers = [];
    var shellCleanup = null;
    var renderSeq = 0;
    var booted = false;
    var booting = false;
    var unauthorizedBound = false;
    var lastUnauthorizedToast = 0;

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
        return h('span', { class: 'air-icon-fallback', 'aria-hidden': 'true' }, '');
    }

    function toast(msg, type, title) {
        var dom = D();
        if (typeof dom.toast === 'function') {
            try {
                dom.toast(msg, type || 'info', title || '');
            } catch (e) { /* ignore */ }
        }
    }

    function alertBox(text, variant, title) {
        var dom = D();
        if (typeof dom.alertBox === 'function') {
            try {
                return dom.alertBox(text, variant || 'info', title || '');
            } catch (e) { /* fallback */ }
        }
        return h('div', { class: 'alert alert-' + (variant || 'info') }, title ? h('strong', {}, title + ' ') : null, String(text || ''));
    }

    function loadingNode(text) {
        var dom = D();
        if (typeof dom.loadingBlock === 'function') {
            try {
                return dom.loadingBlock(text || '加载中…');
            } catch (e) { /* fallback */ }
        }
        return h('div', { class: 'air-empty' }, h('div', { class: 'air-muted' }, text || '加载中…'));
    }

    function session() {
        try {
            return window.AirAPI.session();
        } catch (e) {
            return null;
        }
    }

    function updateSession(patch) {
        var cur = session();
        if (!cur) {
            return null;
        }
        var merged = Object.assign({}, cur, patch || {});
        var remember = merged.remember !== undefined ? !!merged.remember : !!cur.remember;
        return window.AirAPI.setSession(merged, remember);
    }

    function clearSession(reason) {
        try {
            window.AirAPI.clearSession();
        } catch (e) { /* ignore */ }
        return reason || '';
    }

    function can(minRole) {
        var s = session();
        if (!s || !s.token) {
            return false;
        }
        var need = roleRank[minRole || 'user'] || 1;
        var have = roleRank[s.role] || 0;
        return have >= need;
    }

    function registerView(name, def) {
        if (!name || !def || typeof def !== 'object') {
            return;
        }
        var d = Object.assign({}, def);
        if (d.nav === undefined) {
            d.nav = true;
        }
        if (!d.minRole) {
            d.minRole = 'user';
        }
        if (!d.group) {
            d.group = '其他';
        }
        if (!d.title) {
            d.title = name;
        }
        if (!d.icon) {
            d.icon = 'activity';
        }
        views[name] = d;
    }

    function onLeave(fn) {
        if (typeof fn === 'function') {
            leaveHandlers.push(fn);
        }
    }

    function cleanupView() {
        var fns = leaveHandlers;
        leaveHandlers = [];
        for (var i = fns.length - 1; i >= 0; i--) {
            try {
                fns[i]();
            } catch (e) {
                if (window.console && console.error) {
                    console.error(e);
                }
            }
        }
        if (shellCleanup) {
            try {
                shellCleanup();
            } catch (e) { /* ignore */ }
            shellCleanup = null;
        }
    }

    function parseHash() {
        var raw = window.location.hash || '';
        if (raw.charAt(0) === '#') {
            raw = raw.slice(1);
        }
        var path = raw;
        var query = '';
        var qi = raw.indexOf('?');
        if (qi >= 0) {
            path = raw.slice(0, qi);
            query = raw.slice(qi + 1);
        }
        if (!path) {
            path = '/dashboard';
        }
        if (path.charAt(0) !== '/') {
            path = '/' + path;
        }
        while (path.length > 1 && path.charAt(path.length - 1) === '/') {
            path = path.slice(0, -1);
        }
        if (path === '/') {
            path = '/dashboard';
        }
        var params;
        try {
            params = new URLSearchParams(query);
        } catch (e) {
            params = new URLSearchParams('');
        }
        return { path: path, params: params, query: query, raw: raw };
    }

    function normalizePath(path) {
        var p = String(path || '/dashboard');
        if (p.charAt(0) === '#') {
            p = p.slice(1);
        }
        if (p.charAt(0) !== '/') {
            p = '/' + p;
        }
        if (!p) {
            p = '/dashboard';
        }
        return p;
    }

    function setHashSilent(path) {
        var target = '#' + normalizePath(path);
        if (window.location.hash === target) {
            return;
        }
        try {
            window.history.replaceState(null, '', target);
        } catch (e) {
            window.location.hash = target;
        }
    }

    function navigate(path) {
        var target = '#' + normalizePath(path);
        if (window.location.hash === target) {
            render();
            return;
        }
        window.location.hash = target;
    }

    function refresh() {
        render();
    }

    function navGroups() {
        var groups = [];
        var map = {};
        Object.keys(views).forEach(function (name) {
            var def = views[name];
            if (!def || def.nav === false || name === 'login') {
                return;
            }
            if (!can(def.minRole || 'user')) {
                return;
            }
            var gname = def.group || '其他';
            if (!map[gname]) {
                map[gname] = { name: gname, items: [] };
                groups.push(map[gname]);
            }
            map[gname].items.push({ name: name, def: def });
        });
        return groups;
    }

    function brandEl() {
        return h('a', { class: 'air-sidebar-brand', href: '#/dashboard', 'aria-label': 'airouter 总览' },
            h('span', { class: 'air-brand-mark' }, icon('zap', 20)),
            h('span', { class: 'air-brand-text' },
                h('span', { class: 'air-brand-name' }, 'airouter'),
                h('span', { class: 'air-brand-sub' }, '推理网关控制台')
            )
        );
    }

    function buildNav(closeFn) {
        var frag = document.createDocumentFragment();
        var current = parseHash().path;
        navGroups().forEach(function (g) {
            var groupEl = h('div', { class: 'air-nav-group' });
            groupEl.appendChild(h('div', { class: 'air-nav-label' }, g.name));
            g.items.forEach(function (item) {
                var active = current === '/' + item.name;
                var link = h('a', {
                    class: 'air-nav-link' + (active ? ' active' : ''),
                    href: '#/' + item.name,
                    title: item.def.title,
                    'aria-current': active ? 'page' : 'false'
                },
                    icon(item.def.icon || 'activity', 16),
                    h('span', { class: 'air-nav-text' }, item.def.title || item.name)
                );
                link.addEventListener('click', function () {
                    if (typeof closeFn === 'function') {
                        closeFn();
                    }
                });
                groupEl.appendChild(link);
            });
            frag.appendChild(groupEl);
        });
        return frag;
    }

    function closeOffcanvas(el) {
        if (!el) {
            return;
        }
        try {
            if (window.bootstrap && window.bootstrap.Offcanvas) {
                var inst = window.bootstrap.Offcanvas.getInstance(el);
                if (!inst) {
                    inst = new window.bootstrap.Offcanvas(el);
                }
                inst.hide();
            }
        } catch (e) { /* ignore */ }
    }

    function userMenu() {
        var s = session() || { email: '', role: 'user', name: '' };
        var role = s.role || 'user';
        var roleLabel = role === 'superadmin' ? '超管' : (role === 'admin' ? '管理员' : '用户');
        var badgeCls = role === 'superadmin' ? 'danger' : (role === 'admin' ? 'warn' : 'accent');
        var display = s.name || s.email || '未登录';
        var menu = h('div', { class: 'dropdown' },
            h('button', {
                type: 'button',
                class: 'btn air-btn-ghost dropdown-toggle d-flex align-items-center gap-2',
                'data-bs-toggle': 'dropdown',
                'aria-expanded': 'false'
            },
                icon('user', 16),
                h('span', { class: 'd-none d-md-inline air-mono' }, display),
                h('span', { class: 'air-badge ' + badgeCls }, roleLabel)
            ),
            h('ul', { class: 'dropdown-menu dropdown-menu-end' },
                h('li', { class: 'dropdown-header air-mono' }, s.email || ''),
                h('li', {}, h('a', { class: 'dropdown-item', href: '#/profile' }, icon('user', 16), h('span', {}, ' 个人资料'))),
                h('li', {}, h('hr', { class: 'dropdown-divider' })),
                h('li', {}, h('button', {
                    type: 'button',
                    class: 'dropdown-item text-danger',
                    onclick: function () {
                        clearSession('logout');
                        navigate('/login');
                    }
                }, icon('logout', 16), h('span', {}, ' 退出登录')))
            )
        );
        return menu;
    }

    function startStatusPoll() {
        var dot = document.querySelector('[data-air-node-dot]');
        var label = document.querySelector('[data-air-node-text]');
        var stopped = false;
        async function poll() {
            if (stopped) {
                return;
            }
            var results;
            try {
                results = await Promise.allSettled([
                    window.AirAPI.health(),
                    window.AirAPI.ready()
                ]);
            } catch (e) {
                results = [];
            }
            if (stopped) {
                return;
            }
            var healthOk = results[0] && results[0].status === 'fulfilled';
            var readyRes = results[1] && results[1].status === 'fulfilled' ? results[1].value : null;
            var readyOk = !!(readyRes && readyRes.ok);
            var cls = 'idle';
            var text = '未知';
            if (!healthOk) {
                cls = 'err';
                text = '不可达';
            } else if (!readyOk) {
                cls = 'warn';
                text = '未就绪';
            } else {
                cls = 'ok';
                text = '在线';
            }
            if (dot) {
                dot.className = 'air-dot ' + cls;
                dot.title = text + (readyRes && readyRes.status ? ' · /readyz ' + readyRes.status : '');
            }
            if (label) {
                label.textContent = text;
            }
        }
        poll();
        var timer = window.setInterval(poll, 15000);
        shellCleanup = function () {
            stopped = true;
            window.clearInterval(timer);
        };
    }

    function buildShell(viewName, viewDef, route, special) {
        var app = document.getElementById('app');
        if (!app) {
            return null;
        }
        clearEl(app);
        var offId = 'airNavOffcanvas';
        var offcanvas = h('div', {
            class: 'offcanvas offcanvas-start d-lg-none air-offcanvas',
            tabindex: '-1',
            id: offId,
            'aria-labelledby': 'airNavOffcanvasLabel'
        },
            h('div', { class: 'offcanvas-header' },
                h('h5', { class: 'offcanvas-title', id: 'airNavOffcanvasLabel' }, 'airouter 导航'),
                h('button', { type: 'button', class: 'btn-close', 'data-bs-dismiss': 'offcanvas', 'aria-label': '关闭导航' })
            ),
            h('div', { class: 'offcanvas-body' },
                buildNav(function () { closeOffcanvas(offcanvas); })
            )
        );
        var sidebar = h('aside', { class: 'air-sidebar d-none d-lg-flex flex-column' },
            brandEl(),
            h('nav', { class: 'air-sidebar-nav flex-grow-1', 'aria-label': '主导航' },
                buildNav(null)
            )
        );
        var topbar = h('header', { class: 'air-topbar' },
            h('button', {
                type: 'button',
                class: 'btn air-icon-btn d-lg-none',
                'data-bs-toggle': 'offcanvas',
                'data-bs-target': '#' + offId,
                'aria-controls': offId,
                'aria-label': '打开导航',
                title: '打开导航'
            }, icon('menu', 20)),
            h('div', { class: 'air-topbar-title' }, (viewDef && viewDef.title) || viewName),
            h('div', { class: 'ms-auto d-flex align-items-center gap-3' },
                h('div', { class: 'd-flex align-items-center gap-2', title: '节点状态' },
                    h('span', { class: 'air-dot idle', 'data-air-node-dot': '' }),
                    h('span', { class: 'air-muted small', 'data-air-node-text': '' }, '检查中')
                ),
                userMenu()
            )
        );
        var content = h('main', { class: 'air-content', id: 'air-view' });
        var main = h('div', { class: 'air-main' }, topbar, content);
        var shell = h('div', { class: 'air-shell' }, sidebar, offcanvas, main);
        app.appendChild(shell);
        document.title = ((viewDef && viewDef.title) || viewName || 'airouter') + ' · airouter';
        startStatusPoll();

        if (special && special.notFound) {
            content.appendChild(emptyPanel(
                'alert',
                '页面不存在',
                '未找到视图「' + viewName + '」，可能链接已失效。',
                '返回总览',
                function () { navigate('/dashboard'); }
            ));
            return content;
        }
        if (special && special.denied) {
            content.appendChild(emptyPanel(
                'shield',
                '权限不足',
                '当前账号角色无权访问该页面。',
                '返回总览',
                function () { navigate('/dashboard'); }
            ));
            return content;
        }
        return content;
    }

    function emptyPanel(iconName, title, text, actionText, actionFn) {
        var box = h('div', { class: 'air-panel air-empty p-4 text-center' },
            h('div', { class: 'air-empty-icon mb-2' }, icon(iconName || 'info', 32)),
            h('div', { class: 'air-empty-title h5' }, title || '暂无内容'),
            h('p', { class: 'air-muted' }, text || '')
        );
        if (actionText && typeof actionFn === 'function') {
            box.appendChild(h('button', {
                type: 'button',
                class: 'btn air-btn-primary',
                onclick: actionFn
            }, actionText));
        }
        return box;
    }

    function showViewError(container, err, seq) {
        if (seq !== renderSeq || !container) {
            return;
        }
        var msg = err && err.message ? err.message : String(err || '未知错误');
        clearEl(container);
        var panel = h('div', { class: 'air-panel p-4' },
            alertBox(msg, 'danger', '页面渲染失败'),
            h('div', { class: 'mt-3' },
                h('button', {
                    type: 'button',
                    class: 'btn air-btn-ghost',
                    onclick: function () { refresh(); }
                }, icon('refresh', 16), h('span', {}, ' 重试'))
            )
        );
        container.appendChild(panel);
        toast(msg, 'error', '页面渲染失败');
    }

    function invokeView(container, viewDef, ctx, seq) {
        var result;
        try {
            result = viewDef.render(container, ctx);
        } catch (err) {
            showViewError(container, err, seq);
            return;
        }
        if (result && typeof result.then === 'function') {
            if (!container.firstChild) {
                container.appendChild(loadingNode('加载中…'));
            }
            result.then(function (cleanup) {
                if (typeof cleanup === 'function' && seq === renderSeq) {
                    onLeave(cleanup);
                }
            }, function (err) {
                if (err && err.name === 'AbortError') {
                    return;
                }
                showViewError(container, err, seq);
            });
        } else if (typeof result === 'function') {
            onLeave(result);
        }
    }

    function renderLogin(route, seq) {
        var app = document.getElementById('app');
        if (!app) {
            return;
        }
        clearEl(app);
        document.title = '登录 · airouter';
        var view = views.login;
        if (!view || typeof view.render !== 'function') {
            app.appendChild(emptyPanel('alert', '登录视图未注册', '缺少 views-auth.js 或脚本加载失败。', '', null));
            return;
        }
        var ctx = { params: route.params, session: null, navigate: navigate, refresh: refresh };
        invokeView(app, view, ctx, seq);
    }

    function render() {
        var seq = ++renderSeq;
        cleanupView();
        var app = document.getElementById('app');
        if (!app) {
            return;
        }
        var route = parseHash();
        var s = session();
        if (!s || !s.token) {
            if (route.path !== '/login') {
                setHashSilent('/login');
                route = parseHash();
            }
            renderLogin(route, seq);
            return;
        }
        if (route.path === '/login') {
            setHashSilent('/dashboard');
            route = parseHash();
        }
        var name = route.path.slice(1);
        var view = views[name];
        if (!view) {
            var content0 = buildShell(name, { title: '未找到页面', icon: 'alert' }, route, { notFound: true });
            if (content0) {
                content0.setAttribute('data-air-empty', 'not-found');
            }
            return;
        }
        if (!can(view.minRole || 'user')) {
            buildShell(name, view, route, { denied: true });
            return;
        }
        var content = buildShell(name, view, route, null);
        if (!content) {
            return;
        }
        var ctx = {
            params: route.params,
            session: session(),
            navigate: navigate,
            refresh: refresh
        };
        invokeView(content, view, ctx, seq);
    }

    function bindGlobalListeners() {
        if (unauthorizedBound) {
            return;
        }
        unauthorizedBound = true;
        window.addEventListener('air:unauthorized', function () {
            clearSession('unauthorized');
            var route = parseHash();
            var alreadyLogin = route.path === '/login';
            var now = Date.now();
            if (now - lastUnauthorizedToast > 1500) {
                lastUnauthorizedToast = now;
                toast('登录已过期，请重新登录', 'warn', '会话失效');
            }
            if (!alreadyLogin) {
                setHashSilent('/login');
                if (booted) {
                    render();
                }
            }
        });
        window.addEventListener('hashchange', function () {
            if (booted) {
                render();
            }
        });
    }

    function bootSplash() {
        return h('div', { class: 'air-boot-splash d-flex align-items-center justify-content-center', style: { minHeight: '60vh' } },
            loadingNode('正在校验会话…')
        );
    }

    async function boot() {
        if (booting || booted) {
            return;
        }
        booting = true;
        bindGlobalListeners();
        var app = document.getElementById('app');
        var s = session();
        if (!s || !s.token) {
            setHashSilent('/login');
            booting = false;
            booted = true;
            render();
            return;
        }
        if (app) {
            clearEl(app);
            app.appendChild(bootSplash());
        }
        try {
            await window.AirAPI.validateSession();
        } catch (err) {
            if (err && err.name === 'AbortError') {
                booting = false;
                return;
            }
            clearSession('validate_failed');
            setHashSilent('/login');
            booting = false;
            booted = true;
            render();
            if (!err || err.status !== 401) {
                toast('会话校验失败，请重新登录', 'warn', '会话失效');
            }
            return;
        }
        var r = parseHash();
        if (!window.location.hash || window.location.hash === '#'
            || window.location.hash === '#/' || r.path === '/login') {
            setHashSilent('/dashboard');
        }
        booting = false;
        booted = true;
        render();
    }

    window.Air = {
        views: views,
        roleRank: roleRank,
        registerView: registerView,
        can: can,
        session: session,
        updateSession: updateSession,
        clearSession: clearSession,
        navigate: navigate,
        onLeave: onLeave,
        refresh: refresh,
        render: render,
        boot: boot
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () {
            boot();
        });
    } else {
        window.setTimeout(boot, 0);
    }
})();
