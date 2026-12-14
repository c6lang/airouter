/*
 * airouter web console — API client (window.AirAPI)
 * 只做浏览器侧协议封装：会话存储、HTTP/JSON、MCP JSON-RPC、SSE 数据面。
 * 不碰 DOM，不打印 token，不引入第三方库。
 */
(function () {
    'use strict';

    var SESSION_KEY = 'airouter.session';
    var PUBLIC_PATHS = ['/auth/login', '/healthz', '/readyz', '/metrics', '/version'];
    var rpcId = 0;
    var unauthorizedAt = 0;
    var SVG_NS = 'http://www.w3.org/2000/svg';

    function ApiError(message, opts) {
        opts = opts || {};
        var err = Error.call(this, message || '请求失败');
        this.name = 'ApiError';
        this.message = message || '请求失败';
        this.status = opts.status || 0;
        this.code = opts.code !== undefined && opts.code !== null ? opts.code : '';
        this.type = opts.type || '';
        this.body = opts.body;
        if (err && err.stack) {
            this.stack = err.stack;
        }
    }
    ApiError.prototype = Object.create(Error.prototype);
    ApiError.prototype.constructor = ApiError;

    function OpError(code, message, raw) {
        var err = Error.call(this, message || code || '操作失败');
        this.name = 'OpError';
        this.code = code || '';
        this.message = message || code || '操作失败';
        this.raw = raw;
        if (err && err.stack) {
            this.stack = err.stack;
        }
    }
    OpError.prototype = Object.create(Error.prototype);
    OpError.prototype.constructor = OpError;

    function pathOnly(path) {
        var s = String(path || '');
        var q = s.indexOf('?');
        if (q >= 0) {
            s = s.slice(0, q);
        }
        var h = s.indexOf('#');
        if (h >= 0) {
            s = s.slice(0, h);
        }
        return s;
    }

    function isPublicPath(path) {
        return PUBLIC_PATHS.indexOf(pathOnly(path)) >= 0;
    }

    function safeParse(text) {
        if (typeof text !== 'string' || text === '') {
            return { ok: false, value: null };
        }
        try {
            return { ok: true, value: JSON.parse(text) };
        } catch (e) {
            return { ok: false, value: null };
        }
    }

    function readStorage(store, key) {
        try {
            if (!store) {
                return null;
            }
            var raw = store.getItem(key);
            if (!raw) {
                return null;
            }
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || typeof parsed.token !== 'string'
                || parsed.token.length === 0) {
                return null;
            }
            return parsed;
        } catch (e) {
            return null;
        }
    }

    function normalizeSession(s, remember) {
        s = s || {};
        var rem = remember !== undefined ? !!remember : !!s.remember;
        return {
            token: typeof s.token === 'string' ? s.token : '',
            email: typeof s.email === 'string' ? s.email : '',
            role: typeof s.role === 'string' && s.role ? s.role : 'user',
            name: typeof s.name === 'string' ? s.name : '',
            remember: rem,
            login_at: typeof s.login_at === 'number' && isFinite(s.login_at)
                ? s.login_at : Date.now()
        };
    }

    function session() {
        var s = readStorage(window.sessionStorage, SESSION_KEY);
        if (!s) {
            s = readStorage(window.localStorage, SESSION_KEY);
        }
        return s ? normalizeSession(s, s.remember) : null;
    }

    function setSession(s, remember) {
        var norm = normalizeSession(s, remember);
        if (!norm.token) {
            throw new ApiError('会话缺少令牌', { status: 0, code: 'invalid_session' });
        }
        var json = JSON.stringify(norm);
        try {
            if (norm.remember) {
                window.localStorage.setItem(SESSION_KEY, json);
                window.sessionStorage.removeItem(SESSION_KEY);
            } else {
                window.sessionStorage.setItem(SESSION_KEY, json);
                window.localStorage.removeItem(SESSION_KEY);
            }
        } catch (e) {
            throw new ApiError('无法写入浏览器存储：' + (e && e.message ? e.message : '未知错误'),
                { status: 0, code: 'storage_error' });
        }
        return norm;
    }

    function clearSession() {
        try {
            window.sessionStorage.removeItem(SESSION_KEY);
        } catch (e) { /* ignore */ }
        try {
            window.localStorage.removeItem(SESSION_KEY);
        } catch (e) { /* ignore */ }
    }

    function handleUnauthorized() {
        clearSession();
        var now = Date.now();
        if (now - unauthorizedAt < 1200) {
            return;
        }
        unauthorizedAt = now;
        try {
            window.dispatchEvent(new CustomEvent('air:unauthorized'));
        } catch (e) { /* ignore */ }
    }

    function errorFromBody(parsed, text, status, statusText) {
        var message = '';
        var code = '';
        var type = '';
        if (parsed && typeof parsed === 'object' && parsed.error !== undefined) {
            var e = parsed.error;
            if (typeof e === 'string') {
                message = e;
            } else if (e && typeof e === 'object') {
                message = e.message || '';
                if (e.code !== undefined && e.code !== null) {
                    code = e.code;
                }
                if (e.type) {
                    type = e.type;
                }
                if (!message && e.data !== undefined) {
                    message = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
                }
            }
        } else if (parsed && typeof parsed === 'object' && parsed.message) {
            message = parsed.message;
        }
        if (!message) {
            message = text ? String(text).trim().slice(0, 600) : '';
        }
        if (!message) {
            message = statusText || ('HTTP ' + status);
        }
        return new ApiError(message, {
            status: status,
            code: code,
            type: type,
            body: parsed !== undefined && parsed !== null ? parsed : text
        });
    }

    async function fetchRaw(path, opts) {
        opts = opts || {};
        var method = opts.method || 'GET';
        var headers = new Headers(opts.headers || {});
        var payload;
        if (opts.body !== undefined && opts.body !== null) {
            var b = opts.body;
            if (typeof b === 'string' || (typeof FormData !== 'undefined' && b instanceof FormData)
                || (typeof Blob !== 'undefined' && b instanceof Blob)
                || (typeof URLSearchParams !== 'undefined' && b instanceof URLSearchParams)
                || (typeof ArrayBuffer !== 'undefined' && b instanceof ArrayBuffer)) {
                payload = b;
            } else {
                payload = JSON.stringify(b);
            }
            if (!headers.has('Content-Type')) {
                headers.set('Content-Type', 'application/json');
            }
        }
        if (!headers.has('Accept')) {
            headers.set('Accept', 'application/json, text/plain, */*');
        }
        if (!headers.has('Authorization') && !isPublicPath(path)) {
            var s = session();
            if (s && s.token) {
                headers.set('Authorization', 'Bearer ' + s.token);
            }
        }
        try {
            return await fetch(path, {
                method: method,
                headers: headers,
                body: payload,
                signal: opts.signal,
                credentials: 'same-origin'
            });
        } catch (err) {
            if (err && err.name === 'AbortError') {
                throw err;
            }
            throw new ApiError('网络错误：' + (err && err.message ? err.message : '无法连接服务器'), {
                status: 0,
                code: 'network_error',
                type: 'network_error'
            });
        }
    }

    async function throwHttpError(res, text, path) {
        var parsedRes = safeParse(text);
        var parsed = parsedRes.ok ? parsedRes.value : undefined;
        var err = errorFromBody(parsed, text, res.status, res.statusText);
        if (res.status === 401 && pathOnly(path) !== '/auth/login') {
            handleUnauthorized();
        }
        throw err;
    }

    async function request(path, opts) {
        opts = opts || {};
        var res = await fetchRaw(path, opts);
        var text = await res.text();
        if (!res.ok) {
            await throwHttpError(res, text, path);
        }
        if (res.status === 204 || res.status === 205 || !text) {
            return null;
        }
        if (opts.rawText) {
            return text;
        }
        var parsed = safeParse(text);
        if (parsed.ok) {
            return parsed.value;
        }
        return text;
    }

    async function getJson(path, opts) {
        opts = opts || {};
        return request(path, { method: 'GET', headers: opts.headers, signal: opts.signal });
    }

    async function getText(path, opts) {
        opts = opts || {};
        return request(path, {
            method: 'GET',
            headers: opts.headers,
            signal: opts.signal,
            rawText: true
        });
    }

    async function health(opts) {
        return getJson('/healthz', opts);
    }

    async function ready() {
        var res = await fetchRaw('/readyz', { method: 'GET' });
        var text = await res.text();
        var parsed = safeParse(text);
        var body = parsed.ok ? parsed.value : (text || null);
        return { status: res.status, ok: res.ok, body: body };
    }

    async function version(opts) {
        return getJson('/version', opts);
    }

    function unescapeLabel(s) {
        return String(s).replace(/\\(.)/g, function (_, ch) {
            if (ch === 'n') { return '\n'; }
            if (ch === 't') { return '\t'; }
            if (ch === 'r') { return '\r'; }
            return ch;
        });
    }

    function parseMetricLine(line) {
        var i = 0;
        var n = line.length;
        while (i < n && /\s/.test(line.charAt(i))) {
            i++;
        }
        if (i >= n || line.charAt(i) === '#') {
            return null;
        }
        var nameStart = i;
        while (i < n && /[a-zA-Z0-9_:]/.test(line.charAt(i))) {
            i++;
        }
        if (i === nameStart) {
            return null;
        }
        var name = line.slice(nameStart, i);
        var labels = {};
        if (i < n && line.charAt(i) === '{') {
            i++;
            while (i < n) {
                while (i < n && (/\s/.test(line.charAt(i)) || line.charAt(i) === ',')) {
                    i++;
                }
                if (i >= n) {
                    return null;
                }
                if (line.charAt(i) === '}') {
                    i++;
                    break;
                }
                var keyStart = i;
                while (i < n && /[a-zA-Z_][a-zA-Z0-9_]*/.test(line.charAt(i))) {
                    i++;
                }
                if (i === keyStart) {
                    return null;
                }
                var key = line.slice(keyStart, i);
                while (i < n && /\s/.test(line.charAt(i))) {
                    i++;
                }
                if (i >= n || line.charAt(i) !== '=') {
                    return null;
                }
                i++;
                while (i < n && /\s/.test(line.charAt(i))) {
                    i++;
                }
                if (i >= n || line.charAt(i) !== '"') {
                    return null;
                }
                i++;
                var valStart = i;
                var rawVal = '';
                var closed = false;
                while (i < n) {
                    var ch = line.charAt(i);
                    if (ch === '\\') {
                        rawVal += line.slice(valStart, i);
                        if (i + 1 < n) {
                            rawVal += ch + line.charAt(i + 1);
                        }
                        i += 2;
                        valStart = i;
                        continue;
                    }
                    if (ch === '"') {
                        rawVal += line.slice(valStart, i);
                        closed = true;
                        i++;
                        break;
                    }
                    i++;
                }
                if (!closed) {
                    return null;
                }
                labels[key] = unescapeLabel(rawVal);
                while (i < n && /\s/.test(line.charAt(i))) {
                    i++;
                }
                if (i < n && line.charAt(i) === ',') {
                    i++;
                }
            }
        }
        while (i < n && /\s/.test(line.charAt(i))) {
            i++;
        }
        var valStart2 = i;
        while (i < n && !/\s/.test(line.charAt(i))) {
            i++;
        }
        var valTok = line.slice(valStart2, i);
        if (!valTok) {
            return null;
        }
        var value = Number(valTok);
        if (isNaN(value)) {
            return null;
        }
        return { name: name, labels: labels, value: value };
    }

    function parseMetrics(text) {
        var src = text === undefined || text === null ? '' : String(text);
        var lines = src.split(/\r?\n/);
        var helps = {};
        var types = {};
        var rows = [];
        var i;
        for (i = 0; i < lines.length; i++) {
            var trimmed = lines[i].trim();
            if (trimmed.indexOf('#') !== 0) {
                continue;
            }
            var m = trimmed.match(/^#\s+(HELP|TYPE)\s+([^\s]+)\s*(.*)$/);
            if (!m) {
                continue;
            }
            if (m[1] === 'HELP') {
                helps[m[2]] = m[3] || '';
            } else {
                types[m[2]] = m[3] || '';
            }
        }
        var byName = new Map();
        for (i = 0; i < lines.length; i++) {
            var line = lines[i];
            if (!line || /^\s*$/.test(line) || /^\s*#/.test(line)) {
                continue;
            }
            var parsed = parseMetricLine(line);
            if (!parsed) {
                continue;
            }
            var row = {
                name: parsed.name,
                labels: parsed.labels,
                value: parsed.value,
                help: helps[parsed.name] || '',
                type: types[parsed.name] || ''
            };
            rows.push(row);
            var prev = byName.get(row.name);
            byName.set(row.name, typeof prev === 'number' ? prev + row.value : row.value);
        }
        return { rows: rows, byName: byName, text: src };
    }

    async function metrics(opts) {
        var text = await getText('/metrics', opts);
        return parseMetrics(text);
    }

    async function models(opts) {
        var res = await getJson('/v1/models', opts);
        if (res && Array.isArray(res.data)) {
            return res.data;
        }
        return [];
    }

    async function login(email, password, remember) {
        var res = await request('/auth/login', {
            method: 'POST',
            body: { email: email, password: password }
        });
        if (!res || !res.token) {
            throw new ApiError('登录响应缺少令牌', { status: 200, code: 'bad_response', body: res });
        }
        var sess = setSession({
            token: res.token,
            email: res.email || email,
            role: res.role || 'user',
            name: res.name || '',
            remember: !!remember,
            login_at: Date.now()
        }, !!remember);
        return sess;
    }

    function mcpPath(side) {
        return side === 'admin' ? '/admin/mcp' : '/mcp';
    }

    function roleSide() {
        var s = session();
        if (s && (s.role === 'admin' || s.role === 'superadmin')) {
            return 'admin';
        }
        return 'user';
    }

    async function mcp(side, method, params, opts) {
        opts = opts || {};
        rpcId += 1;
        var body = { jsonrpc: '2.0', id: rpcId, method: method };
        if (params !== undefined) {
            body.params = params;
        }
        var res = await request(mcpPath(side), {
            method: 'POST',
            body: body,
            signal: opts.signal
        });
        if (res && typeof res === 'object' && res.error) {
            var e = res.error;
            var msg = typeof e === 'string' ? e : (e.message || 'MCP 调用失败');
            var code = (e && typeof e === 'object' && e.code !== undefined && e.code !== null)
                ? e.code : '';
            var type = (e && typeof e === 'object' && e.data && e.data.type)
                ? e.data.type : 'rpc_error';
            throw new ApiError(msg, { status: 200, code: code, type: type, body: res });
        }
        return res;
    }

    async function toolsCall(side, name, args, opts) {
        opts = opts || {};
        var res = await mcp(side, 'tools/call', { name: name, arguments: args || {} }, opts);
        var result = res && res.result;
        if (!result || typeof result !== 'object') {
            throw new ApiError('MCP 响应缺少 result', {
                status: 200,
                code: 'bad_response',
                body: res
            });
        }
        var text = '';
        if (Array.isArray(result.content) && result.content[0]
            && typeof result.content[0].text === 'string') {
            text = result.content[0].text;
        }
        if (result.isError) {
            var raw = text || '';
            var idx = raw.indexOf(':');
            var code = '';
            var message = '';
            if (idx > 0) {
                code = raw.slice(0, idx).trim();
                message = raw.slice(idx + 1).trim();
            } else {
                code = raw.trim() || 'ERROR';
                message = raw.trim() || '操作失败';
            }
            throw new OpError(code, message, raw);
        }
        if (text) {
            var parsed = safeParse(text);
            return parsed.ok ? parsed.value : text;
        }
        return result;
    }

    function sideForOp(op, side) {
        if (side === 'admin' || side === 'user') {
            return side;
        }
        return String(op || '').indexOf('admin.') === 0 ? 'admin' : 'user';
    }

    async function callOp(op, args, opts) {
        opts = opts || {};
        args = args || {};
        var side = sideForOp(op, opts.side);
        var json = await toolsCall(side, 'api.call', { op: op, args: args }, { signal: opts.signal });
        if (json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'result')) {
            return json.result;
        }
        return json;
    }

    async function listOps(opts) {
        opts = opts || {};
        var side = opts.side === 'admin' || opts.side === 'user' ? opts.side : roleSide();
        var args = {};
        if (opts.query !== undefined && opts.query !== null && opts.query !== '') {
            args.query = String(opts.query);
        }
        if (opts.namespace !== undefined && opts.namespace !== null && opts.namespace !== '') {
            args.namespace = String(opts.namespace);
        }
        if (opts.mutating !== undefined && opts.mutating !== null && opts.mutating !== '') {
            args.mutating = opts.mutating === 'false' ? false : !!opts.mutating;
        }
        if (opts.limit !== undefined && opts.limit !== null && opts.limit !== '') {
            args.limit = Number(opts.limit);
        }
        if (opts.offset !== undefined && opts.offset !== null && opts.offset !== '') {
            args.offset = Number(opts.offset);
        }
        var json = await toolsCall(side, 'api.list', args, { signal: opts.signal });
        json = json && typeof json === 'object' ? json : {};
        return {
            total: typeof json.total === 'number' ? json.total : 0,
            has_more: !!json.has_more,
            ops: Array.isArray(json.ops) ? json.ops : []
        };
    }

    async function describeOp(op, side, opts) {
        opts = opts || {};
        var sd = sideForOp(op, side);
        return toolsCall(sd, 'api.describe', { op: op }, { signal: opts.signal });
    }

    async function apiVersion(side, opts) {
        opts = opts || {};
        var sd = side === 'admin' || side === 'user' ? side : roleSide();
        return toolsCall(sd, 'api.version', {}, { signal: opts.signal });
    }

    async function validateSession() {
        var cur = session();
        if (!cur || !cur.token) {
            throw new ApiError('未登录', { status: 401, code: 'missing_token' });
        }
        var me = await callOp('user.me', {}, { side: 'user' });
        me = me && typeof me === 'object' ? me : {};
        var merged = setSession({
            token: cur.token,
            email: typeof me.email === 'string' && me.email ? me.email : cur.email,
            role: typeof me.role === 'string' && me.role ? me.role : cur.role,
            name: typeof me.name === 'string' ? me.name : cur.name,
            remember: cur.remember,
            login_at: cur.login_at
        }, cur.remember);
        return merged;
    }

    function extractChatContent(raw) {
        if (!raw || typeof raw !== 'object') {
            return '';
        }
        var msg = raw.choices && raw.choices[0]
            ? (raw.choices[0].message || raw.choices[0].delta) : null;
        if (!msg) {
            return '';
        }
        var c = msg.content;
        if (typeof c === 'string') {
            return c;
        }
        if (Array.isArray(c)) {
            var out = '';
            for (var i = 0; i < c.length; i++) {
                var p = c[i];
                if (typeof p === 'string') {
                    out += p;
                } else if (p && typeof p.text === 'string') {
                    out += p.text;
                } else if (p && typeof p.content === 'string') {
                    out += p.content;
                }
            }
            return out;
        }
        return '';
    }

    function extractResponsesText(raw) {
        if (!raw || typeof raw !== 'object') {
            return '';
        }
        if (typeof raw.output_text === 'string' && raw.output_text.length > 0) {
            return raw.output_text;
        }
        var out = '';
        if (Array.isArray(raw.output)) {
            for (var i = 0; i < raw.output.length; i++) {
                var item = raw.output[i];
                if (!item || typeof item !== 'object') {
                    continue;
                }
                var content = item.content;
                if (Array.isArray(content)) {
                    for (var j = 0; j < content.length; j++) {
                        var c = content[j];
                        if (typeof c === 'string') {
                            out += c;
                        } else if (c && typeof c.text === 'string') {
                            out += c.text;
                        }
                    }
                } else if (content && typeof content.text === 'string') {
                    out += content.text;
                }
            }
        }
        return out;
    }

    function apiErrorFromJson(data, status) {
        if (data && typeof data === 'object' && data.error !== undefined) {
            var e = data.error;
            if (typeof e === 'string') {
                return new ApiError(e, { status: status, body: data });
            }
            if (e && typeof e === 'object') {
                return new ApiError(e.message || '请求失败', {
                    status: status,
                    code: e.code !== undefined && e.code !== null ? e.code : '',
                    type: e.type || '',
                    body: data
                });
            }
        }
        var msg = data && typeof data === 'object' && data.message
            ? data.message : ('HTTP ' + status);
        return new ApiError(msg, { status: status, body: data });
    }

    function numField(v) {
        if (v === undefined || v === null || v === '') {
            return undefined;
        }
        var n = Number(v);
        return isNaN(n) ? undefined : n;
    }

    function deltaTextOf(delta) {
        if (typeof delta === 'string') {
            return delta;
        }
        if (delta === undefined || delta === null) {
            return '';
        }
        if (typeof delta === 'object') {
            if (typeof delta.text === 'string') {
                return delta.text;
            }
            if (typeof delta.content === 'string') {
                return delta.content;
            }
        }
        return '';
    }

    async function streamData(path, payload, mode, signal, onDelta) {
        var res = await fetchRaw(path, {
            method: 'POST',
            body: payload,
            signal: signal,
            headers: { 'Accept': 'text/event-stream' }
        });
        if (!res.ok) {
            var errText = await res.text();
            await throwHttpError(res, errText, path);
        }
        var ctype = (res.headers.get('content-type') || '').toLowerCase();
        if (ctype.indexOf('text/event-stream') < 0) {
            var fullText = await res.text();
            var parsed = safeParse(fullText);
            if (!parsed.ok) {
                throw new ApiError('流式响应既不是 SSE 也不是合法 JSON', {
                    status: res.status,
                    code: 'bad_response',
                    body: fullText
                });
            }
            var data = parsed.value;
            if (data && typeof data === 'object' && data.error) {
                throw apiErrorFromJson(data, res.status);
            }
            var fallbackContent = mode === 'chat'
                ? extractChatContent(data) : extractResponsesText(data);
            if (fallbackContent && typeof onDelta === 'function') {
                onDelta(fallbackContent, data);
            }
            return {
                content: fallbackContent,
                usage: data && data.usage ? data.usage : null,
                events: [],
                raw: fullText,
                status: res.status
            };
        }
        if (!res.body || typeof res.body.getReader !== 'function') {
            throw new ApiError('当前浏览器不支持流式读取', {
                status: res.status,
                code: 'stream_unsupported'
            });
        }

        var events = [];
        var content = '';
        var usage = null;
        var rawText = '';
        var done = false;
        var frameLines = [];
        var reader = res.body.getReader();
        var decoder = new TextDecoder('utf-8');
        var lineBuf = '';

        function handleEvent(ev, eventName) {
            if (!ev || typeof ev !== 'object') {
                events.push(ev);
                return;
            }
            if (eventName && !ev.type) {
                ev.type = eventName;
            }
            events.push(ev);
            if (mode === 'chat') {
                if (ev.error) {
                    throw apiErrorFromJson(ev, res.status);
                }
                var choice = ev.choices && ev.choices[0];
                if (choice) {
                    var delta = choice.delta || choice.message;
                    if (delta) {
                        var t = '';
                        if (typeof delta.content === 'string') {
                            t = delta.content;
                        } else if (Array.isArray(delta.content)) {
                            for (var i = 0; i < delta.content.length; i++) {
                                t += deltaTextOf(delta.content[i]);
                            }
                        }
                        if (t) {
                            content += t;
                            if (typeof onDelta === 'function') {
                                onDelta(t, ev);
                            }
                        }
                    }
                }
                if (ev.usage) {
                    usage = ev.usage;
                }
                return;
            }
            var type = ev.type || eventName || '';
            if (type === 'response.output_text.delta') {
                var dt = deltaTextOf(ev.delta);
                if (dt) {
                    content += dt;
                    if (typeof onDelta === 'function') {
                        onDelta(dt, ev);
                    }
                }
            } else if (type === 'response.completed') {
                if (ev.response && typeof ev.response === 'object') {
                    if (ev.response.usage) {
                        usage = ev.response.usage;
                    }
                    if (!content) {
                        var full = extractResponsesText(ev.response);
                        if (full) {
                            content = full;
                        }
                    }
                }
                if (ev.usage && !usage) {
                    usage = ev.usage;
                }
            } else if (type === 'response.failed' || type === 'error') {
                var msg = '';
                if (ev.response && ev.response.error && ev.response.error.message) {
                    msg = ev.response.error.message;
                } else if (ev.error && ev.error.message) {
                    msg = ev.error.message;
                } else if (ev.message) {
                    msg = ev.message;
                }
                throw new ApiError(msg || '流式响应错误', {
                    status: res.status,
                    code: (ev.error && ev.error.code) || (ev.response && ev.response.error
                        && ev.response.error.code) || '',
                    type: 'stream_error',
                    body: ev
                });
            }
        }

        function processFrame() {
            if (!frameLines.length) {
                return;
            }
            var dataLines = [];
            var eventName = '';
            for (var i = 0; i < frameLines.length; i++) {
                var line = frameLines[i];
                if (!line || line.charAt(0) === ':') {
                    continue;
                }
                var idx = line.indexOf(':');
                var field;
                var value;
                if (idx < 0) {
                    field = line;
                    value = '';
                } else {
                    field = line.slice(0, idx);
                    value = line.slice(idx + 1);
                    if (value.charAt(0) === ' ') {
                        value = value.slice(1);
                    }
                }
                if (field === 'data') {
                    dataLines.push(value);
                } else if (field === 'event') {
                    eventName = value;
                }
            }
            frameLines = [];
            if (!dataLines.length) {
                return;
            }
            var dataStr = dataLines.join('\n');
            if (dataStr.trim() === '[DONE]') {
                done = true;
                return;
            }
            var parsedEv = safeParse(dataStr);
            if (!parsedEv.ok) {
                events.push({ event: eventName || 'message', data: dataStr });
                return;
            }
            handleEvent(parsedEv.value, eventName);
        }

        function handleLine(line) {
            if (line === '') {
                processFrame();
                return;
            }
            frameLines.push(line);
        }

        try {
            while (!done) {
                var chunk = await reader.read();
                if (chunk.done) {
                    break;
                }
                var piece = decoder.decode(chunk.value, { stream: true });
                rawText += piece;
                lineBuf += piece;
                var nl;
                while ((nl = lineBuf.indexOf('\n')) >= 0) {
                    var one = lineBuf.slice(0, nl);
                    lineBuf = lineBuf.slice(nl + 1);
                    if (one.charAt(one.length - 1) === '\r') {
                        one = one.slice(0, -1);
                    }
                    handleLine(one);
                    if (done) {
                        break;
                    }
                }
            }
            if (!done) {
                var tail = decoder.decode();
                if (tail) {
                    rawText += tail;
                    lineBuf += tail;
                }
                if (lineBuf.length) {
                    var last = lineBuf;
                    if (last.charAt(last.length - 1) === '\r') {
                        last = last.slice(0, -1);
                    }
                    handleLine(last);
                }
                processFrame();
            } else {
                try { await reader.cancel(); } catch (e) { /* ignore */ }
            }
        } catch (err) {
            try { await reader.cancel(); } catch (e) { /* ignore */ }
            if (err && err.name === 'AbortError') {
                throw err;
            }
            if (err instanceof ApiError) {
                throw err;
            }
            throw new ApiError('读取流式响应失败：' + (err && err.message ? err.message : '未知错误'), {
                status: res.status,
                code: 'stream_error'
            });
        } finally {
            try { reader.releaseLock(); } catch (e) { /* ignore */ }
        }
        return {
            content: content,
            usage: usage,
            events: events,
            raw: rawText,
            status: res.status
        };
    }

    async function chat(params, onDelta) {
        params = params || {};
        var payload = { model: params.model, messages: params.messages };
        var temp = numField(params.temperature);
        if (temp !== undefined) {
            payload.temperature = temp;
        }
        var maxTok = numField(params.max_tokens);
        if (maxTok !== undefined) {
            payload.max_tokens = maxTok;
        }
        var stream = !!params.stream;
        if (stream) {
            payload.stream = true;
        }
        var path = '/v1/chat/completions';
        if (stream) {
            return streamData(path, payload, 'chat', params.signal, onDelta);
        }
        var res = await fetchRaw(path, {
            method: 'POST',
            body: payload,
            signal: params.signal,
            headers: { 'Accept': 'application/json' }
        });
        var text = await res.text();
        if (!res.ok) {
            await throwHttpError(res, text, path);
        }
        var parsed = safeParse(text);
        if (!parsed.ok) {
            throw new ApiError('响应不是合法 JSON', {
                status: res.status,
                code: 'bad_response',
                body: text
            });
        }
        var raw = parsed.value;
        if (raw && typeof raw === 'object' && raw.error) {
            throw apiErrorFromJson(raw, res.status);
        }
        return {
            content: extractChatContent(raw),
            usage: raw && raw.usage ? raw.usage : null,
            raw: raw,
            status: res.status
        };
    }

    async function responses(params, onDelta) {
        params = params || {};
        var payload = { model: params.model, input: params.input };
        if (params.instructions !== undefined && params.instructions !== null
            && params.instructions !== '') {
            payload.instructions = params.instructions;
        }
        var stream = !!params.stream;
        if (stream) {
            payload.stream = true;
        }
        var path = '/v1/responses';
        if (stream) {
            return streamData(path, payload, 'responses', params.signal, onDelta);
        }
        var res = await fetchRaw(path, {
            method: 'POST',
            body: payload,
            signal: params.signal,
            headers: { 'Accept': 'application/json' }
        });
        var text = await res.text();
        if (!res.ok) {
            await throwHttpError(res, text, path);
        }
        var parsed = safeParse(text);
        if (!parsed.ok) {
            throw new ApiError('响应不是合法 JSON', {
                status: res.status,
                code: 'bad_response',
                body: text
            });
        }
        var raw = parsed.value;
        if (raw && typeof raw === 'object' && raw.error) {
            throw apiErrorFromJson(raw, res.status);
        }
        return {
            content: extractResponsesText(raw),
            usage: raw && raw.usage ? raw.usage : null,
            raw: raw,
            status: res.status
        };
    }

    window.AirAPI = {
        SESSION_KEY: SESSION_KEY,
        ApiError: ApiError,
        OpError: OpError,
        session: session,
        setSession: setSession,
        clearSession: clearSession,
        login: login,
        validateSession: validateSession,
        request: request,
        getJson: getJson,
        getText: getText,
        health: health,
        ready: ready,
        version: version,
        metrics: metrics,
        models: models,
        parseMetrics: parseMetrics,
        mcp: mcp,
        toolsCall: toolsCall,
        callOp: callOp,
        listOps: listOps,
        describeOp: describeOp,
        apiVersion: apiVersion,
        chat: chat,
        responses: responses,
        extractChatContent: extractChatContent,
        extractResponsesText: extractResponsesText,
        SVG_NS: SVG_NS
    };
})();
