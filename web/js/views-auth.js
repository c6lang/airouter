/*
 * airouter web console — 登录视图（login）
 * 邮箱口令登录 + 已有 JWT / API key 直接登录；不套外壳，直接渲染到 #app。
 */
(function () {
    'use strict';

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
        var dom = D();
        if (!el) {
            return;
        }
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
                return dom.alertBox(text, variant || 'danger', title || '');
            } catch (e) { /* fallback */ }
        }
        return h('div', { class: 'alert alert-' + (variant || 'danger'), role: 'alert' },
            title ? h('strong', {}, title + ' ') : null,
            String(text || '')
        );
    }

    function field(opts) {
        var dom = D();
        if (typeof dom.field === 'function') {
            return dom.field(opts);
        }
        var input = h('input', {
            type: opts.type === 'password' ? 'password' : 'text',
            class: 'form-control',
            id: opts.id || ('air-f-' + (opts.name || 'x')),
            name: opts.name || '',
            placeholder: opts.placeholder || ''
        });
        if (opts.value !== undefined && opts.value !== null) {
            input.value = opts.value;
        }
        var wrap = h('div', { class: 'mb-3' },
            h('label', { class: 'form-label', for: input.id }, opts.label || ''),
            input,
            opts.hint ? h('div', { class: 'form-text air-hint' }, opts.hint) : null
        );
        return { wrap: wrap, input: input };
    }

    function heroSide() {
        var features = [
            'OpenAI 兼容 /v1/chat/completions 与 /v1/responses',
            'SSE 流式透传，逐块回传模型输出',
            '多供应商加权路由、健康熔断与故障转移',
            'MCP 控制面：用户自助与超管管理统一入口',
            '实时指标、审计与状态快照热更新'
        ];
        var list = h('ul', { class: 'air-feature-list' });
        features.forEach(function (text) {
            list.appendChild(h('li', {},
                h('span', { class: 'air-feature-check' }, icon('check', 14)),
                h('span', {}, text)
            ));
        });
        return h('section', { class: 'air-login-hero' },
            h('div', { class: 'air-glow', 'aria-hidden': 'true' }),
            h('div', { class: 'air-orbit air-orbit-1', 'aria-hidden': 'true' }),
            h('div', { class: 'air-orbit air-orbit-2', 'aria-hidden': 'true' }),
            h('div', { class: 'air-orbit air-orbit-3', 'aria-hidden': 'true' }),
            h('div', { class: 'air-login-brand' },
                h('span', { class: 'air-brand-mark' }, icon('zap', 26)),
                h('span', { class: 'air-login-brand-name' }, 'airouter')
            ),
            h('h1', { class: 'air-login-headline' }, 'AI 推理网关控制台'),
            h('p', { class: 'air-login-tagline' },
                '一个入口管理数据面、供应商、模型与用户配额；C6 静态二进制内嵌，开箱即用。'),
            list,
            h('div', { class: 'air-login-meta air-muted' },
                h('span', { class: 'air-chip' }, icon('shield', 14), h('span', {}, ' 控制面仅 MCP')),
                h('span', { class: 'air-chip' }, icon('zap', 14), h('span', {}, ' 零外部 CDN'))
            )
        );
    }

    function loginErrorMessage(err) {
        if (err && err.status === 429) {
            return '登录尝试过于频繁，请稍后再试。';
        }
        if (err && err.status === 401) {
            return '邮箱或密码错误，请检查后重试。';
        }
        if (err && err.status === 0) {
            return '无法连接服务器，请检查网络或节点状态。';
        }
        if (err && err.status === 503) {
            return '服务暂不可用（可能正在启动或排空中）。';
        }
        return err && err.message ? err.message : '登录失败，请稍后重试。';
    }

    function tokenErrorMessage(err) {
        if (err && err.status === 401) {
            return '令牌无效、已过期，或对应用户已被停用。';
        }
        if (err && err.status === 403) {
            return '令牌权限不足或已被拒绝。';
        }
        if (err && err.status === 0) {
            return '无法连接服务器，请检查网络或节点状态。';
        }
        return err && err.message ? err.message : '令牌校验失败。';
    }

    function setBusy(btn, busy, idleText, busyText) {
        if (!btn) {
            return;
        }
        btn.disabled = !!busy;
        btn.textContent = busy ? busyText : idleText;
    }

    function buildCard() {
        var alertWrap = h('div', { class: 'air-login-alert', 'aria-live': 'polite' });
        function showError(msg, title) {
            clearEl(alertWrap);
            alertWrap.appendChild(alertBox(msg, 'danger', title || '登录失败'));
        }
        function clearError() {
            clearEl(alertWrap);
        }

        var emailF = field({
            label: '邮箱',
            name: 'email',
            type: 'email',
            id: 'air-login-email',
            placeholder: 'you@example.com',
            required: true
        });
        var pwdF = field({
            label: '密码',
            name: 'password',
            type: 'password',
            id: 'air-login-password',
            placeholder: '输入密码',
            required: true
        });
        var rememberInput = h('input', {
            type: 'checkbox',
            class: 'form-check-input',
            id: 'air-login-remember'
        });
        var rememberWrap = h('div', { class: 'form-check mb-3' },
            rememberInput,
            h('label', { class: 'form-check-label', for: 'air-login-remember' }, '记住登录（在此设备保持会话）')
        );
        var submitBtn = h('button', {
            type: 'submit',
            class: 'btn air-btn-primary w-100',
            id: 'air-login-submit'
        }, '登录');

        var form = h('form', { class: 'air-login-form', novalidate: 'novalidate' },
            emailF.wrap,
            pwdF.wrap,
            rememberWrap,
            submitBtn
        );
        form.addEventListener('submit', async function (ev) {
            ev.preventDefault();
            clearError();
            var email = String(emailF.input && emailF.input.value ? emailF.input.value : '').trim();
            var password = String(pwdF.input && pwdF.input.value ? pwdF.input.value : '');
            var remember = !!rememberInput.checked;
            if (!email) {
                showError('请输入邮箱。');
                if (emailF.input) { emailF.input.focus(); }
                return;
            }
            if (!password) {
                showError('请输入密码。');
                if (pwdF.input) { pwdF.input.focus(); }
                return;
            }
            setBusy(submitBtn, true, '登录', '登录中…');
            try {
                await window.AirAPI.login(email, password, remember);
                window.Air.navigate('/dashboard');
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    return;
                }
                showError(loginErrorMessage(err));
            } finally {
                setBusy(submitBtn, false, '登录', '登录中…');
            }
        });

        var tokenInputWrap = field({
            label: 'JWT 或 API Key',
            name: 'token',
            type: 'textarea',
            id: 'air-login-token',
            rows: 3,
            placeholder: '粘贴 eyJ... 或 sk-air-...',
            hint: '令牌只保存在当前浏览器，不会显示在页面或日志中。'
        });
        if (tokenInputWrap.input) {
            tokenInputWrap.input.classList.add('air-input-mono');
            tokenInputWrap.input.setAttribute('spellcheck', 'false');
            tokenInputWrap.input.setAttribute('autocomplete', 'off');
        }
        var tokenBtn = h('button', {
            type: 'button',
            class: 'btn air-btn-ghost w-100',
            id: 'air-login-token-submit'
        }, '使用令牌登录');
        var tokenBox = h('div', { class: 'collapse', id: 'air-token-login' },
            h('div', { class: 'air-login-token-box pt-3' },
                tokenInputWrap.wrap,
                tokenBtn
            )
        );
        tokenBtn.addEventListener('click', async function () {
            clearError();
            var raw = String(tokenInputWrap.input && tokenInputWrap.input.value
                ? tokenInputWrap.input.value : '').trim();
            raw = raw.replace(/^Bearer\s+/i, '').trim();
            if (!raw) {
                showError('请粘贴 JWT 或 sk-air API Key。', '令牌登录失败');
                if (tokenInputWrap.input) { tokenInputWrap.input.focus(); }
                return;
            }
            var remember = !!rememberInput.checked;
            setBusy(tokenBtn, true, '使用令牌登录', '校验中…');
            try {
                window.AirAPI.setSession({
                    token: raw,
                    email: '',
                    role: 'user',
                    name: '',
                    remember: remember,
                    login_at: Date.now()
                }, remember);
            } catch (err) {
                setBusy(tokenBtn, false, '使用令牌登录', '校验中…');
                showError(err && err.message ? err.message : '无法保存会话。', '令牌登录失败');
                return;
            }
            try {
                await window.AirAPI.validateSession();
                window.Air.navigate('/dashboard');
            } catch (err) {
                if (err && err.name === 'AbortError') {
                    return;
                }
                window.AirAPI.clearSession();
                showError(tokenErrorMessage(err), '令牌登录失败');
            } finally {
                setBusy(tokenBtn, false, '使用令牌登录', '校验中…');
            }
        });

        var toggleBtn = h('button', {
            type: 'button',
            class: 'btn air-btn-ghost btn-sm w-100 mt-3',
            'data-bs-toggle': 'collapse',
            'data-bs-target': '#air-token-login',
            'aria-expanded': 'false',
            'aria-controls': 'air-token-login'
        }, icon('key', 14), h('span', {}, ' 使用已有令牌登录'));

        return h('section', { class: 'air-login-card air-panel' },
            h('div', { class: 'air-login-card-head' },
                h('div', { class: 'air-login-card-badge' }, icon('shield', 18)),
                h('h2', { class: 'air-login-card-title' }, '登录控制台'),
                h('p', { class: 'air-muted mb-0' }, '使用账号密码，或直接粘贴 JWT / API Key。')
            ),
            alertWrap,
            form,
            toggleBtn,
            tokenBox
        );
    }

    function render(container, ctx) {
        var s = window.Air.session();
        if (s && s.token) {
            window.Air.navigate('/dashboard');
            return;
        }
        clearEl(container);
        var page = h('div', { class: 'air-login' },
            heroSide(),
            buildCard()
        );
        container.appendChild(page);
        var emailInput = page.querySelector('#air-login-email');
        if (emailInput && typeof emailInput.focus === 'function') {
            try { emailInput.focus(); } catch (e) { /* ignore */ }
        }
    }

    window.Air.registerView('login', {
        title: '登录',
        icon: 'shield',
        group: '系统',
        nav: false,
        minRole: 'user',
        render: render
    });
})();
