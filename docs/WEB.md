# Web 控制台（Bootstrap 5 · 科技风）

> 状态：已实现并验收（v0.1.0 增量功能）
> 相关：[MCP.md](MCP.md) · [API.md](API.md) · [DESIGN.md](DESIGN.md) · [CONFIG.md](CONFIG.md)

## 1. 目标与边界

给 airouter 增加一个**内嵌**的浏览器控制台：

- 入口 `GET /`、`GET /ui/`（都返回同一个 `index.html`），静态资源在 `/ui/...`；
- 使用 **Bootstrap 5.3.3**（vendored 到 `web/vendor/`，不依赖 CDN）+
  自定义科技风主题（深色底、青/蓝/紫霓虹、网格/光晕、玻璃拟态、等宽数字）；
- 覆盖全部现有能力：登录、概览、数据面 Playground（chat / responses /
  流式）、用户自助（me/models/usage/keys）、管理面（用户、key、供应商、
  模型、绑定、限额、审计、观测）、MCP 操作浏览器（动态表单）、运维页
  （healthz/readyz/version/metrics）；
- **不新增 REST 管理端点**：控制台是现有 MCP（`/mcp`、`/admin/mcp`）与
  数据面（`/auth/login`、`/v1/*`、`/healthz` 等）的浏览器客户端；后端只
  增加静态资源路由与内嵌资源解压；
- 后端暂未实现的操作（`admin.stats` / `admin.usage.list` /
  `admin.cluster.nodes` / `admin.provider.probe` / `admin.state.reload` /
  `user.models` / `user.usage`，返回 `UNSUP`）在 UI 中**显式展示未实现
  提示**，不伪造数据；`user.models` 在收到 UNSUP 时回退到 `GET /v1/models`。

## 2. 后端设计（C6）

### 2.1 路由与模块

- `air.app` 增加路由 `APP_RT_WEB`：`/`、`/ui`、`/ui/*`（GET；POST → 405）；
  排空期间静态 UI 仍可访问（与探针/元数据同级），MCP/数据面仍 503；
- 新模块 `src/air/web.c6`（`air.web`，错误槽 `0x6115`）：
  - `int web_init(void)`：启动期在 `app_run()` 里调用一次，把所有内嵌资源
    解压到静态只读缓冲（之后只读，跨 worker 安全）；失败返回 -1，UI 回 503；
  - `async int h_web(void *conn)`：解析请求路径 → 资源查表 → `http_reply`
    200/404/503；未知 `/ui/...` 回 404；不接受 `..`、`%2e` 等越界路径；
  - 3 个 `test` 块：资源解压与内容、路径映射/越界、内容类型/缺失路径。
- 新模块 `air.web_assets`（生成，错误槽 `0x6116`）：资源元数据表 + 加载器；
  生成的数据模块 `air.web_asset_boot`、`air.web_asset_core`、
  `air.web_asset_views1/2/3` 只含压缩后的 base64 行与访问器，无业务逻辑。
  views 组 10 个资源按 base64 行数均衡自动拆成 3 个模块（当前生成 533/549/546
  行，加访问器后仍远低于 1200 行上限），避免前端增长撑爆单文件上限。
- `errbase.def` 增加 `air.web 0x6115`、`air.web_assets 0x6116`；
- `c6c.yaml` 的 `sources:` 加入 7 个新文件（`web.c6`、`web_assets.c6`、5 个
  数据模块）；`app.c6` 的 `app_route_of`、方法门测试、drain 豁免、dispatch、
  `app_run` 初始化同步更新。

### 2.2 内嵌资源管线

- 源文件在 `web/`（HTML/CSS/JS + vendored Bootstrap）；**提交生成物**
  `src/air/web_asset_*.c6`、`src/air/web_assets.c6`；
- `scripts/gen_web_assets.py`：
  - 读 `web/` 下固定清单（见 §3.1），每个文件 gzip -9（`mtime=0` 可复现）
    → base64 → 按 76 字符分行写入对应数据模块；
  - 生成 `src/air/web_assets.c6`：表项含 URL 路径、Content-Type、组号
    （0 boot / 1 core / 2..4 views1..3）、资源 id、原始长度；
    `web_assets_load(id, &buf, &len)` 用 `std.encoding.base64` +
    `std.encoding.gzip` 解压，`malloc` 只在启动期发生；
  - views 组 10 个资源按 base64 行数贪心均衡分配到 `views1/2/3` 三个数据模块
    （模块名固定，`c6c.yaml` 同步列全），每个模块只含分配给它的资源行数组与
    按全局资源 id 分派的访问器；
  - 校验每个生成文件 ≤1200 行、行宽 ≤88、无 tab；超出直接报错；
  - `--check` 只比较不写（供 CI 用）；支持 `--web-dir` / `--out-dir` 供
    测试 fixture；
- Makefile：新增 `web-assets`（运行生成器），`debug` / `release` 依赖它；
  `web-assets-check` 供 `test` 校验生成物与 `web/` 一致；
- 单文件静态 ELF 因此自带完整 UI，部署不需要额外静态目录。

### 2.3 资源清单（17 项）

| URL | 源文件 | Content-Type |
|---|---|---|
| `/ui/`（及 `/ui/index.html`） | `web/index.html` | `text/html; charset=utf-8` |
| `/ui/css/app.css` | `web/css/app.css` | `text/css; charset=utf-8` |
| `/ui/css/user.css` | `web/css/user.css` | `text/css; charset=utf-8` |
| `/ui/css/playground.css` | `web/css/playground.css` | `text/css; charset=utf-8` |
| `/ui/css/admin.css` | `web/css/admin.css` | `text/css; charset=utf-8` |
| `/ui/css/explorer.css` | `web/css/explorer.css` | `text/css; charset=utf-8` |
| `/ui/js/dom.js` | `web/js/dom.js` | `text/javascript; charset=utf-8` |
| `/ui/js/api.js` | `web/js/api.js` | `text/javascript; charset=utf-8` |
| `/ui/js/app.js` | `web/js/app.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-auth.js` | `web/js/views-auth.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-dashboard.js` | `web/js/views-dashboard.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-user.js` | `web/js/views-user.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-playground.js` | `web/js/views-playground.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-admin.js` | `web/js/views-admin.js` | `text/javascript; charset=utf-8` |
| `/ui/js/views-explorer.js` | `web/js/views-explorer.js` | `text/javascript; charset=utf-8` |
| `/ui/vendor/bootstrap.min.css` | `web/vendor/bootstrap.min.css` | `text/css; charset=utf-8` |
| `/ui/vendor/bootstrap.bundle.min.js` | `web/vendor/bootstrap.bundle.min.js` | `text/javascript; charset=utf-8` |

分组：`boot` = 2 个 vendor 文件；`core` = index + app.css + dom/api/app；
`views` = 其余 CSS + 6 个 views 脚本，生成时按行数均衡拆到
`views1/2/3` 三个数据模块。`/`、`/ui`、`/ui/index.html` 在 `air.web` 里映射到
`/ui/`（index.html）。

## 3. 前端契约

### 3.1 文件与加载顺序

`index.html` 里经典脚本顺序（不要用 ES module，避免 MIME/缓存问题）：

1. `/ui/vendor/bootstrap.bundle.min.js`
2. `/ui/js/dom.js` → `window.AirDOM`
3. `/ui/js/api.js` → `window.AirAPI`
4. `/ui/js/app.js` → `window.Air`（`DOMContentLoaded` 时 `Air.boot()`）
5. `views-auth.js`、`views-dashboard.js`、`views-user.js`、
   `views-playground.js`、`views-admin.js`、`views-explorer.js`
   （都调用 `Air.registerView(name, def)`）

CSS：`bootstrap.min.css` → `app.css` → `user.css` → `playground.css` →
`admin.css` → `explorer.css`。

`index.html` 只包含 `#app`、`#toast-root`、`#modal-root` 三个挂载点，不放
业务 DOM。所有动态文本用 `textContent` / `AirDOM.h` 构造，禁止把用户/接口
数据拼进 `innerHTML`（静态模板字符串除外，必须自行 `AirDOM.esc`）。

### 3.2 `window.AirDOM`（dom.js）

必须导出（挂到 `window.AirDOM`）：

- `h(tag, attrs, ...children)`：创建元素；`attrs` 支持 `class`, `id`,
  `text`, `html`（仅可信静态）, `dataset`, `style`（对象）, `on<Event>`
  函数, `aria-*`/`data-*`/普通属性；字符串 child 变文本节点；
- `qs(sel, root)` / `qsa(sel, root)` / `clear(el)`；
- `icon(name, size=18)` → SVGElement；`iconHTML(name, size)` → string；
  内置图标名至少：dashboard, activity, chat, layers, user, key, chart,
  users, server, cube, shield, logs, cpu, terminal, settings, refresh,
  plus, trash, edit, copy, check, x, eye, eyeOff, search, play, stop,
  logout, menu, link, zap, clock, alert, info, chevronRight, external；
- 格式化：`fmtTime(ms)`, `fmtDate(ms)`, `fmtAgo(ms)`, `fmtNum(n)`,
  `fmtMicro(n)`（微美元→`$x.xxxx`）, `fmtBytes(n)`, `fmtDuration(ms)`,
  `fmtMs(n)`；
- `esc(s)`；`toast(msg, type='info', title='')`（type: info/success/warn/error）；
- `confirm({title, message, confirmText, cancelText, variant})` →
  `Promise<boolean>`；
- `modal({title, body, footer, size='', onClose})` → `{el, bodyEl, close()}`，
  用 Bootstrap Modal；`footer` 接受 Node / Node[] / null；
- `copy(text, okMsg)`（navigator.clipboard + 回退）；
- `jsonView(value)` → 带语法高亮的 `<pre class="json-view">`（安全）；
- `emptyState({icon, title, text, action})`、`badge(text, variant)`、
  `alertBox(text, variant='info', title='')`、`loadingBlock(text)`；
- `field({label, name, type='text', value, options, placeholder, hint,
  required, rows, min, max, step, disabled, id})` →
  `{wrap, input}`；type 支持 text/password/number/select/textarea/checkbox/
  json（json 是 textarea + 等宽字体）；`options` 为 `[{value,label}]`；
  `wrap` 是带 `.mb-3` 的 Bootstrap 表单组。

### 3.3 `window.AirAPI`（api.js）

- 会话存储：`localStorage` / `sessionStorage` 的 `airouter.session`，对象
  `{token, email, role, name, remember, login_at}`；`remember=true` 存
  localStorage，否则 sessionStorage；读取时两边都查；`clearSession()` 清两边；
- `session()` / `setSession(s, remember)` / `clearSession()`；
- `login(email, password, remember)` → `POST /auth/login`，成功后
  `setSession({token, email, role, ...})` 并返回 session；
- `validateSession()` → 调 `user.me`（MCP 用户面），成功则更新
  `email/role/name` 并返回；401 时清会话并触发
  `window.dispatchEvent(new CustomEvent('air:unauthorized'))`；
- `request(path, {method='GET', body, headers, signal})`：JSON 请求/解析；
  失败抛 `ApiError`（`status`, `code`, `type`, `message`, `body`）；
  401 触发 `air:unauthorized`（登录接口本身除外）；
- `getJson(path, {signal})`、`getText(path)`、`health()`、`ready()`
  （503 不抛，返回 `{status, ok, body}`）、`version()`、`metrics()`
  （返回 `{rows, byName, text}`；`rows` 每项 `{name, labels, value, help,
  type}`，`byName` 是 `Map<name, number>`，同名多条取和）、`models()`
  （`GET /v1/models` → `data` 数组）；
- MCP：`mcp(side, method, params, {signal})`（side=`'user'|'admin'`，
  路径 `/mcp` 或 `/admin/mcp`）；`toolsCall(side, name, args)`；
  `callOp(op, args={}, {side})`：side 缺省按 `op` 前缀（`admin.`→admin，
  其余→user）；`tools/call` 的 `result.isError` 解析 `"CODE: message"` 抛
  `OpError(code, message)`；成功返回 `api.call` 内层 `result`；
  `listOps({side, query, namespace, mutating, limit, offset})`；
  `describeOp(op, side)`；`apiVersion(side)`；
- 数据面：`chat({model, messages, temperature, max_tokens, stream, signal},
  onDelta)` 与 `responses({model, input, stream, signal}, onDelta)`：
  - 非流式返回 `{content, usage, raw, status}`；
  - 流式用 `fetch` + `ReadableStream` 解析 SSE（`data:` 行、空行分帧、
    `[DONE]` 结束），chat 取 `choices[0].delta.content`，responses 取
    `response.output_text.delta` 的 `delta`；每段调用 `onDelta(text, event)`；
    返回 `{content, usage, events, raw, status}`；
  - 错误响应解析 OpenAI `{"error":{message,type,code}}` 抛 `ApiError`；
    `AbortError` 原样抛出；
- 导出 `ApiError` / `OpError` 类。

### 3.4 `window.Air`（app.js）

- `registerView(name, def)`：`def = {title, icon, group, nav, minRole,
  render(container, ctx)}`；`minRole` ∈ `'user'|'admin'|'superadmin'`（默认
  `'user'`）；`nav` 默认 true；`ctx = {params, session, navigate,
  refresh}`，`params` 是 hash 里 `?` 后的 `URLSearchParams`；
- `views` 注册表；`roleRank = {user:1, admin:2, superadmin:3}`；
  `can(minRole)`；`session()` / `updateSession(patch)` /
  `clearSession(reason)`；
- hash 路由：`#/login`、`#/dashboard`、`#/playground`、`#/models`、
  `#/keys`、`#/usage`、`#/profile`、`#/admin/users`、`#/admin/keys`、
  `#/admin/providers`、`#/admin/models`、`#/admin/limits`、
  `#/admin/audit`、`#/admin/observability`、`#/explorer`、`#/ops`；
  `navigate(path)` 设置 `location.hash`；同 hash 重新渲染；
- 启动：无会话 → `#/login`；有会话 → `validateSession()`（失败则清会话回
  login），然后渲染当前 hash；默认 `#/dashboard`；
- 视图切换时清理上一视图注册的定时器/监听（`Air.onLeave(fn)`）；
- 外壳：左侧固定侧边栏（桌面）/ Bootstrap Offcanvas（移动端）、顶部栏
  （品牌、当前页标题、节点状态点、用户角色下拉、退出）；导航按
  `group` 分组、按 `minRole` 隐藏；`#/login` 不套外壳；
- 全局监听 `air:unauthorized`：清会话、回 login、toast「登录已过期」；
- 视图渲染异常捕获：显示错误面板 + toast，不让页面空白。

### 3.5 视图功能清单

**views-auth.js**（`login`，nav=false，public）
- 科技风登录页：品牌 hero + 表单卡；邮箱/口令/记住登录；提交 loading/错误
  alert；支持「使用 API Key / JWT 直接登录」折叠输入（粘贴后调
  `validateSession()` 验证）；已登录自动跳 dashboard。

**views-dashboard.js**（`dashboard`，组「概览」，icon activity）
- 状态卡：`/healthz`（ok/role/version/node_id/state_version/draining）、
  `/readyz`（ready/reason）、`/version`（pid/workers/started_ms）、
  MCP `api.version`（state_version/ops_visible/ops_total）；
- 指标卡 + 迷你趋势图：解析 `/metrics` 的 `airouter_requests_total`、
  `airouter_inflight`、`airouter_conns`、`airouter_workers`、
  `airouter_uptime_seconds`、`airouter_state_version`、`airouter_ready`、
  `airouter_draining`；每 5s 刷新（`Air.onLeave` 清定时器），用增量算
  RPS；canvas 或 SVG 画 sparkline（不引第三方图表库）；
- 管理员额外显示最近审计（`admin.audit.list` limit 8）与快捷入口；
- 快捷操作按钮：Playground / Keys / Explorer / 管理页。

**views-user.js**（组「账户」/「数据面」）
- `profile`（组账户，icon user）：`user.me` 详情、角色、配额、key 数；
- `keys`（组账户，icon key）：`user.key.list` 表格；新建（name/scopes
  复选 infer/self/expires_ms 可选）；创建成功弹出**一次性 secret 模态框**
  可复制并警告只显示一次；吊销二次确认；刷新；
- `models`（组数据面，icon layers）：先调 `user.models`；若 UNSUP 则回退
  `GET /v1/models` 并在页面标注「来自 /v1/models」；展示模型名/kind/
  available；快捷跳 Playground；
- `usage`（组账户，icon chart）：调 `user.usage`（可传 since_ms）；UNSUP
  时显示说明卡；有数据时展示请求数/输入输出 token/成本/错误数。

**views-playground.js**（`playground`，组数据面，icon chat）
- 模型下拉（`/v1/models`，失败可手输）；端点切换 Chat Completions /
  Responses（Bootstrap tabs 或 radio）；
- Chat：system prompt + 多轮消息列表（用户输入发送，保留上下文，可清空）；
  temperature / max_tokens / stream 开关；
- Responses：input 文本域（可选 instructions）+ stream 开关；
- 发送：调用 `AirAPI.chat` / `AirAPI.responses`，流式增量渲染到输出区
  （带光标/自动滚动），可中止（AbortController）；显示延迟、usage、
  HTTP 状态；错误 alert；
- 原始响应/事件查看（折叠 pre）；「复制 curl」按钮（token 用
  `$AIR_TOKEN` 占位，绝不显示真实 token）。

**views-admin.js**（全部 `minRole:'admin'`，组「管理」）
- `admin/users`（icon users）：`admin.user.list` 分页 + 客户端搜索；新建
  （email/password/name/role/quota_micro；superadmin 角色仅 superadmin 可
  选）；编辑（enabled/role/quota_micro/note，空 role/note 表示不改）；
  重置口令；删除（确认）；跳转该用户 keys；
- `admin/keys`（icon key）：从 `admin.user.list` 取用户下拉 + 手输邮箱；
  `admin.key.list {email}` 列表；新建（email/name/scopes/expires_ms）；
  一次性 secret 模态框；吊销确认；
- `admin/providers`（icon server）：`admin.provider.list` 卡片/表格（健康
  0 健康/1 熔断/2 半开，models 列表，weight/priority，cost）；新建/编辑
  模态框覆盖全部字段（id, base_url, api_key, kind, tls_verify,
  pin_sha256, sni, timeout_ms, first_byte_ms, max_conns, weight, priority,
  cost_cap_micro, enabled, headers JSON）；编辑时 api_key 留空=保持原值；
  删除确认（有绑定会 CONFLICT 提示）；探测按钮（UNSUP 显式提示）；
- `admin/models`（icon cube）：`admin.model.list`；新建/编辑模型
  （name/upstream/kind chat|responses/enabled）；删除；绑定/解绑
  （model/provider/weight/priority），绑定后刷新列表；
- `admin/limits`（icon shield）：`admin.limits.get` 表单 6 项；保存
  `admin.limits.set`；非 superadmin 禁用保存并提示；刷新；
- `admin/audit`（icon logs）：`admin.audit.list`（limit 可选 50/100/200/
  500）表格 + 搜索 + detail 模态；刷新；
- `admin/observability`（icon cpu）：分区展示 `admin.stats`、
  `admin.usage.list`、`admin.cluster.nodes`、`admin.state.version`、
  `admin.state.reload`（superadmin）；UNSUP 用统一说明卡展示（不要空白/
  不要伪造）；state.version 正常展示；reload 成功/失败 toast。

**views-explorer.js**（组「工具」/「系统」）
- `explorer`（icon terminal）：MCP 操作浏览器：side 选择（用户面/管理面，
  管理面仅 admin+）、搜索框 → `api.list`；点选操作 → `api.describe` 渲染
  动态表单（string/integer/boolean + required 标记，可选 JSON 原始模式）；
  执行 → `api.call`，展示耗时、结果 JSON（`jsonView`）/错误
  `CODE: message`；最近调用历史；复制结果；
- `ops`（icon activity）：`/healthz`、`/readyz`、`/version` 卡片 +
  `/metrics` 解析表（可按名称过滤）与原始文本折叠；自动刷新开关（5s，
  `Air.onLeave` 清理）。

### 3.6 视觉规范（科技风）

- 深色底 `#05070d` / `#070b14`，面板半透明 `rgba(13,20,36,.72)` +
  `backdrop-filter: blur(14px)`，边框 `rgba(56,189,248,.16)`；
- 主色青 `#22d3ee` / 蓝 `#3b82f6` / 紫 `#8b5cf6`，成功 `#34d399`，
  警告 `#fbbf24`，危险 `#f87171`；文本 `#e6f1ff`，次文本 `#8aa0bd`；
- 背景：径向渐变光晕 + 48px 网格线（`repeating-linear-gradient`），
  可加极淡扫描线；`prefers-reduced-motion` 下关闭动画；
- 字体：系统无衬线（含 PingFang SC / Microsoft YaHei），数字/代码/表格
  数值用等宽 `ui-monospace, SFMono-Regular, Consolas, monospace`；
- 卡片 14px 圆角、细边框、悬浮微光；状态点带脉冲；标题可用渐变文字；
- 组件基于 Bootstrap 5.3 dark（`data-bs-theme="dark"`）：navbar/offcanvas、
  card、table、badge、modal、toast、tabs、form、dropdown、spinner、
  alert、progress；自定义 CSS 覆盖 `--bs-*` 变量与 `.air-*` 类；
- 响应式：≥992px 固定侧栏，窄屏 offcanvas；表格 `.table-responsive`；
  卡片栅格自动换行；
- 可访问性：表单 label、按钮 `aria-label`/title、焦点可见、对比度足够、
  模态 Escape/焦点由 Bootstrap 处理；不要用纯颜色传达唯一状态（配文字）。

### 3.6.1 共享 CSS 类与变量（app.css 提供，所有视图复用）

CSS 变量：`--air-bg`, `--air-bg-2`, `--air-panel`, `--air-panel-2`,
`--air-border`, `--air-border-strong`, `--air-accent`, `--air-accent-2`,
`--air-accent-3`, `--air-text`, `--air-muted`, `--air-ok`, `--air-warn`,
`--air-bad`, `--air-mono`, `--air-radius`。

外壳/布局：`.air-shell`, `.air-sidebar`, `.air-sidebar-brand`,
`.air-nav-group`, `.air-nav-label`, `.air-nav-link`（含 `.active`）,
`.air-main`, `.air-topbar`, `.air-topbar-title`, `.air-content`,
`.air-page-head`, `.air-page-title`, `.air-page-sub`, `.air-toolbar`,
`.air-split`。

面板/卡片：`.air-panel`, `.air-panel-head`, `.air-panel-title`,
`.air-panel-body`, `.air-card`, `.air-kpi-grid`, `.air-stat`,
`.air-stat-label`, `.air-stat-value`, `.air-stat-hint`, `.air-stat-icon`。

表格/代码：`.air-table`, `.air-mono`, `.air-muted`, `.air-code`,
`.air-json`（`jsonView` 使用）, `.air-chip`。

表单/按钮：`.air-form-grid`, `.air-form-actions`, `.air-hint`,
`.air-input-mono`, `.air-btn-primary`, `.air-btn-ghost`, `.air-icon-btn`,
`.air-search`。

状态/反馈：`.air-dot`（`.ok`/`.warn`/`.err`/`.idle`/`.accent`）、
`.air-pulse`, `.air-badge`, `.air-empty`, `.air-secret`, `.air-skeleton`。

登录：`.air-login`, `.air-login-hero`, `.air-login-card`, `.air-orbit`,
`.air-feature-list`, `.air-glow`。

视图专属样式放各自的 `web/css/{user,playground,admin,explorer}.css`，不要
改 `app.css`（避免并行冲突）；能用 Bootstrap 5.3 工具类就不写新 CSS。

### 3.7 安全

- token 只存浏览器 storage，不写日志、不显示在页面（curl 示例用占位符）；
- 所有接口数据通过 DOM API 写入；`jsonView` 内部转义；
- 一次性 secret 只显示一次；关闭模态框后从 DOM 移除；
- 静态资源无认证（登录页需要），不暴露任何 State/配置；
- 401 统一清会话回登录；403/UNSUP 等业务错误展示服务端消息；
- `index.html` 带 CSP meta：`default-src 'self'; script-src 'self';
  style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src
  'self'; base-uri 'none'; form-action 'self'`。

## 4. 测试与验收

- C6 单测：`air.web` ≥3 个 test 块（资源加载、路径映射/越界、类型/缺失）；
  `app.c6` 路由/方法门测试覆盖 `/`、`/ui/`、`/ui/app.js`、POST 405；
- e2e：`tests/e2e.py` 新增 `web-ui` 与 `web-ui-browser` 两个用例（总数 21）：
  - `GET /`、`GET /ui`、`GET /ui/` → 200 `text/html`，含 `<!doctype html>`、
    `id="app"` 与关键资源引用；
  - 全部 5 个 CSS + 9 个 JS + 2 个 vendor 文件 → 200、类型正确、内容非空
    （bootstrap 含 `Bootstrap`）；
  - `/ui/nope`、`/ui/../etc/passwd`、`/ui/%2e%2e/%2e%2e/etc/passwd`、
    `/ui/js/`、`/ui/css/app.css/` → 404 JSON；
  - `POST /ui/`、`POST /ui/js/app.js` → 405；`/healthz`、`/nope` 行为不变；
  - `web-ui-browser`：headless Chromium 打开 `/ui/`，确认登录页 DOM 渲染
    （无 chromium 时 Skip）；
- 浏览器深度冒烟（已执行，脚本为一次性 CDP 验证）：登录 → 总览 → 15 个视图
  全部渲染；新建 Key 弹出一次性 secret；Playground 流式收到上游回复；
  Explorer 执行 `user.me`；管理端新建用户；限额表单回填；全程 0 console
  error / 0 JS 异常 / 0 网络失败；
- 门禁：`make lint`（29 文件）、`make check`、`make test`（28 模块 / 385 test）、
  `make debug`、`make release`（5,724,896 字节）、`make link-audit`、
  `make web-assets-check`、`make e2e`（21 项）全绿。

## 5. 已知边界

- 后端 `A_NONE` 的 7 个操作仍返回 `UNSUP`（见 `docs/MCP.md` §6），UI 只做
  诚实展示，不伪造数据；
- 控制台不引入新的管理 REST 接口；所有管理动作仍走 MCP，审计与权限与
  MCP 完全一致；
- 不引入前端构建工具链（无 npm/webpack/vite）：手写原生 JS + Bootstrap
  5.3.3，改动后运行 `make web-assets` 重新嵌入。
