# MCP 控制面（唯一管理接口，查询式工具）

> 对外**只有** MCP 作为管理协议：没有 REST 管理端点。内置 Web 控制台
> （`GET /ui/`，见 [WEB.md](WEB.md)）只是现有 MCP（`/mcp`、`/admin/mcp`）与
> 数据面的浏览器客户端，不新增 REST 管理端点；权限、审计与错误语义与 MCP
> 完全一致。
>
> `tools/list` 只暴露 **4 个稳定的元工具**；所有管理能力是**操作注册表**
> （operations）里的数据行，用「先 list、再 describe、最后 call」渐进披露。
> 这样以后加 API 不会膨胀工具定义（agent 的 context 与 `tools/list` 体积恒定）。

| 入口 | 谁 | 认证 | 可见操作 |
|---|---|---|---|
| `POST /mcp` | 用户 | `Bearer <JWT>` 或 `Bearer sk-air-*` | `user.*` 自助操作 |
| `POST /admin/mcp` | 管理员 / 超管 | 同上，要求 `role>=admin` | 管理操作（按角色过滤） |

浏览器 Web 控制台（`/ui/`）是上述两个入口的客户端：它不新增接口，只按当前
登录身份调用 `/mcp` 或 `/admin/mcp`。

## 1. 传输与协议

- HTTP/1.1，`Content-Type: application/json`；响应 `application/json; charset=utf-8`；
- JSON-RPC 2.0 **单请求**（不批处理）；`id` 原样回显（数字/字符串/null）；
- `Mcp-Session-Id` 可选：本服务无会话状态，收到就回同一个 id；
- 支持方法：
  - `initialize` → `{protocolVersion:"2025-06-18", capabilities:{tools:{listChanged:false}},
    serverInfo:{name:"airouter",version:"0.1.0"}}`
  - `notifications/initialized`、`notifications/cancelled` → HTTP 204（无 body）
  - `tools/list` → **固定 4 个**工具（见 §2）
  - `tools/call` → `{content:[{type:"text",text:"<JSON>"}],isError:false}`
  - `ping` → `{}`
- 未知方法 → `-32601`；坏 JSON → `-32700`；参数缺失/类型错 → `-32602`；
  鉴权失败 → HTTP 401 + `-32001`；越权 → HTTP 403 + `-32003`；
  限流 → HTTP 429 + `-32029`。

### 1.1 为什么是查询式（渐进披露）

| 方案 | `tools/list` 体积 | 加一个新 API 的代价 | agent 用法 |
|---|---|---|---|
| 每个能力一个工具 | O(操作数)，每个带完整 `inputSchema`（本服务 ~28 个操作，估 12–20 KB） | 工具列表变长，旧客户端 context 变贵 | 直接 call |
| **查询式（本设计）** | **恒定 ~1.5 KB（4 个元工具）** | 注册表加一行，`tools/list` 不变 | `api.list` → `api.describe` → `api.call` |

代价是多一跳（list/describe），但 list/describe 结果小、可缓存；对 agent
来说「先看目录再查一个条目」本来就更省 token，也避免一次塞 2 万个 token 的
schema 进上下文。

### 1.2 工具结果约定

- 成功：`content[0].text` 是**紧凑 JSON**（对象或数组），`isError:false`；
- 业务失败：`isError:true`，`text` 形如 `"DENIED: 只有超管能修改供应商"`，
  首词是稳定错误码（`INVAL|NOTFOUND|DENIED|CONFLICT|LIMIT|STATE|UNSUP`）；
- 时间字段一律 Unix 毫秒；金额单位微美元（`micro`）；令牌数整数；
- 任何操作都不回显密钥明文，唯一例外是 `key.create` 类操作的 `secret`（仅一次）。

## 2. 元工具（`tools/list` 恒定的 4 个）

### 2.1 `api.version`

入参 `{}` → `{server:"airouter",version:"0.1.0",ops_total:28,ops_visible:6,
state_version:7}`。`ops_visible` 是当前身份可见的操作数。

### 2.2 `api.list`

入参：

```json
{"query?":"user","namespace?":"admin","mutating?":false,
 "limit?":50,"offset?":0}
```

出参（**不含 schema**，每行 ≤200 字节）：

```json
{"total":28,"has_more":true,"ops":[
  {"op":"admin.user.create","summary":"创建用户（email 即用户名）",
   "mutating":true,"scope":"admin"},
  {"op":"admin.user.list","summary":"分页列出用户","mutating":false,"scope":"admin"}
]}
```

- `query` 对 `op` 与 `summary` 做大小写不敏感子串匹配；
- 排序稳定：按 `op` 字典序；
- 只返回当前身份**可调用**的操作（越权的直接不可见，减少误试）。

### 2.3 `api.describe`

入参 `{"op":"admin.user.create"}` → 该操作的完整定义（只有这一个，通常 <1 KB）：

```json
{"op":"admin.user.create","summary":"创建用户（email 即用户名）",
 "description":"口令用 md5(alt||password) 存储；role 白名单 user|admin|superadmin。",
 "mutating":true,"scope":"admin",
 "input_schema":{"type":"object","required":["email","password"],
   "properties":{"email":{"type":"string"},"password":{"type":"string",...
   },"name":{"type":"string"},"role":{"type":"string",
     "enum":["user","admin","superadmin"]},"quota_micro":{"type":"integer"}},
   "additionalProperties":false},
 "output_schema":{"type":"object","properties":{"uid":{"type":"integer"},...}},
 "examples":[{"args":{"email":"bob@example.com","password":"long-random"},
              "result":{"uid":2,"email":"bob@example.com","role":"user"}}]}
```

未知操作名 → JSON-RPC `-32602`（与 `api.call` 同一条通道，见 §2.4 的表）；
查得到操作但该字段/对象业务上不存在 → `isError:true` + `NOTFOUND`。

### 2.4 `api.call`

入参 `{"op":"admin.user.create","args":{...}}`。
出参：`content[0].text` = `{"op":"admin.user.create","result":{...}}`，
`isError:false`；业务失败 `isError:true` + `"CODE: message"`。

**两条错误通道必须分清**（`tests/e2e.py` 的 `mcp-unknown-op` 用例按此断言）：

| 情形 | 通道 | 形态 |
|---|---|---|
| `op` 名字不存在 / 未注册 | **JSON-RPC 错误** | `{"jsonrpc":"2.0","id":N,"error":{"code":-32602,...}}` |
| `op` 存在但参数不合 schema | **JSON-RPC 错误** | `-32602` |
| `op` 存在、参数合法，但业务拒绝/查不到 | `result.isError` | `result.isError=true`，`text = "CODE: message"` |
| `op` 存在、参数合法、业务成功 | `result.isError` | `result.isError=false`，`text = {...}` |

理由：操作名不属于「业务数据」，它是协议层面的 `params`；把它当业务错误会让
客户端无法区分「我调错了工具」和「工具执行结果是不存在」。MCP 规范里
`tools/call` 找不到工具同样是 invalid params。

- `args` 必须过 `input_schema` 校验（未知字段拒绝，类型/枚举/范围严格）；
- `mutating:true` 的操作成功后写审计（失败也记 `DENIED`/`INVAL` 的尝试）；
- 一次 `api.call` 只执行一个操作；需要多个就多次调用（幂等由操作自己保证）。

## 3. 操作注册表

命名：`<namespace>.<action>`，namespace ∈ `user`（`/mcp`）与 `admin`
（`/admin/mcp`）。`scope` 是**最小角色**：`user` / `admin` / `superadmin`。

> 新增 API 的流程：在 `air.mcp` 的操作表加一行（op/summary/schema/scope/函数
> 指针）+ 在 `air.admin` 或 `air.auth` 实现处理函数 + 加 test。`tools/list`
> **不用动**，agent 用 `api.list` 就能发现新操作。

### 3.1 用户命名空间（`/mcp`）

| op | 变更 | scope | 入参 | 出参 |
|---|---|---|---|---|
| `user.me` | 否 | user | `{}` | `{email,role,name,enabled,created_ms,quota_micro,keys}` |
| `user.models` | 否 | user | `{}` | `[{name,kind,available}]` |
| `user.usage` | 否 | user | `{since_ms?}` | `{requests,in_tokens,out_tokens,cost_micro,errors,since_ms}` |
| `user.key.list` | 否 | user | `{}` | `[{id,name,prefix,scopes,enabled,created_ms,expires_ms}]` |
| `user.key.create` | 是 | user | `{name,scopes?,expires_ms?}` | `{id,prefix,secret,scopes,expires_ms}` |
| `user.key.revoke` | 是 | user | `{id}` | `{revoked:true,id}` |

`user.key.create` 的 `scopes` 只能是 `infer` / `self` 子集（默认
`infer,self`），不能自授 `admin`；每用户 key ≤32 个。

### 3.2 管理命名空间（`/admin/mcp`）

`admin` 可用的操作：用户/密钥的读写 + 全部只读观测。
`superadmin` 额外可用：供应商/模型/绑定/限额的写操作、`state.reload`。

| op | 变更 | scope | 入参 | 出参 |
|---|---|---|---|---|
| `admin.user.create` | 是 | admin | `{email,password,name?,role?="user",quota_micro?=0}` | `{uid,email,role,created_ms}` |
| `admin.user.list` | 否 | admin | `{query?,limit?=50,offset?=0}` | `{total,users:[...]}` |
| `admin.user.update` | 是 | admin | `{email,enabled?,role?,quota_micro?,note?}` | `{user}` |
| `admin.user.delete` | 是 | admin | `{email}` | `{deleted:true,email}` |
| `admin.user.reset_password` | 是 | admin | `{email,password}` | `{reset:true,email}` |
| `admin.key.create` | 是 | admin | `{email,name,scopes?,expires_ms?}` | `{id,prefix,secret,scopes}` |
| `admin.key.list` | 否 | admin | `{email?}` | 同 `user.key.list` + `email` |
| `admin.key.revoke` | 是 | admin | `{id}` | `{revoked:true,id}` |
| `admin.provider.list` | 否 | admin | `{}` | `[{id,base_url,kind,enabled,weight,priority,health,models,cost_used_micro,cost_cap_micro}]` |
| `admin.provider.probe` | 否 | admin | `{id}` | `{ok,status,ms,error?}`（`GET <base>/v1/models`） |
| `admin.provider.upsert` | 是 | **superadmin** | `{id,base_url,api_key,kind?="openai",tls_verify?,pin_sha256?,sni?,timeout_ms?,first_byte_ms?,max_conns?,weight?,priority?,cost_cap_micro?,enabled?,headers?}` | `{provider}`（`api_key` 脱敏 `sk-***abcd`） |
| `admin.provider.delete` | 是 | **superadmin** | `{id,force?}` | `{deleted:true,id}`（有绑定且无 `force` → `CONFLICT`） |
| `admin.model.upsert` | 是 | **superadmin** | `{name,upstream?,kind?="chat",enabled?}` | `{model}` |
| `admin.model.list` | 否 | admin | `{}` | `[{name,upstream,kind,enabled,bindings:[{provider,weight,priority}]}]` |
| `admin.model.delete` | 是 | **superadmin** | `{name}` | `{deleted:true,name}` |
| `admin.bind` | 是 | **superadmin** | `{model,provider,weight?=100,priority?=0}` | `{model,bindings:[...]}` |
| `admin.unbind` | 是 | **superadmin** | `{model,provider}` | `{model,bindings:[...]}` |
| `admin.limits.get` | 否 | admin | `{}` | `{limits}` |
| `admin.limits.set` | 是 | **superadmin** | `{per_user_rps?,global_rps?,per_user_inflight?,user_quota_micro?,max_request_bytes?,max_attempts?}` | `{limits}` |
| `admin.stats` | 否 | admin | `{}` | `{node_id,uptime_s,state_version,users,keys,providers,models,requests_total,errors_total,inflight,rps}` |
| `admin.usage.list` | 否 | admin | `{email?,limit?=50}` | `[{email,model,provider,requests,in_tokens,out_tokens,cost_micro,errors,since_ms}]` |
| `admin.cluster.nodes` | 否 | admin | `{}` | `[{node_id,addr,started_ms,inflight,state_version,age_ms,stale}]` |
| `admin.audit.list` | 否 | admin | `{limit?=100}` | `[{ts,actor,action,target,detail}]` |
| `admin.state.version` | 否 | admin | `{}` | `{version,updated_ms}` |
| `admin.state.reload` | 是 | **superadmin** | `{}` | `{version,reloaded:bool}` |

语义要点：

- **多对多**：`admin.bind` 幂等（已存在则更新 weight/priority）；一个模型
  ≤16 家绑定，一家可挂任意多个模型；`weight` 1..1000、`priority` 0..100
  （大者优先）；
- `base_url` 必须 `http(s)://`；`api_key` 传空串表示更新时保持不变；
- `role` 白名单 `user|admin|superadmin`，**只有 superadmin 能创建/提升
  superadmin**；不能删除/禁用自己；不能删掉最后一个 enabled 的 superadmin；
- `admin.provider.probe` 会真实打一次上游（计费风险自负，`GET /v1/models`
  通常不计费），超时 5s。

## 4. 审计

每个写操作（含失败）追加一条，随 State 持久化，环形上限 4096：

```json
{"ts":1734000000000,"actor":"alice@example.com","action":"admin.user.create",
 "target":"bob@example.com","detail":"{\"role\":\"user\"}"}
```

`actor` 是 JWT 的 `sub` 或 key 的 `email`，永不含密钥。

## 5. 示例（curl）

```sh
JWT=$(curl -s -X POST http://127.0.0.1:8787/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"admin@local","password":"..."}' | jq -r .token)

MCP() { curl -s -X POST http://127.0.0.1:8787/admin/mcp \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",$2}"; }

MCP tools/list              '"params":{}' | jq '.result.tools[].name'
MCP tools/call              '"params":{"name":"api.list","arguments":{"namespace":"admin","limit":10}}' | jq -r '.result.content[0].text'
MCP tools/call              '"params":{"name":"api.describe","arguments":{"op":"admin.bind"}}' | jq -r '.result.content[0].text'
MCP tools/call              '"params":{"name":"api.call","arguments":{"op":"admin.provider.upsert","args":{"id":"openai-main","base_url":"https://api.openai.com","api_key":"sk-..."}}}'
MCP tools/call              '"params":{"name":"api.call","arguments":{"op":"admin.bind","args":{"model":"gpt-4o","provider":"openai-main","weight":100,"priority":10}}}'
```

## 6. 实现状态（v0.1.0）

**已实现**：

- 传输：`POST /mcp`（用户面）、`POST /admin/mcp`（管理面）；请求体必须是
  JSON-RPC 2.0；`initialize` / `ping` / `tools/list` / `tools/call` /
  `notifications/*`（204）；4 个元工具（`api.version` / `api.list` /
  `api.describe` / `api.call`）与静态操作注册表；
- 鉴权：JWT（HS256）与 `sk-air-` API key；无/坏凭证 → HTTP 401 +
  `-32001`；角色不足 → HTTP 403 + `-32003`；坏 JSON → `-32700`；参数不合法
  → `-32602`；业务失败 `result.isError=true` + `"CODE: msg"`；
- 用户面操作：`user.me`、`user.key.create/list/revoke`；
- 管理面操作：`admin.user.{create,update,delete,reset_password,list}`、
  `admin.key.{create,list,revoke}`、`admin.provider.{upsert,delete,list}`、
  `admin.model.{upsert,delete,list}`、`admin.bind/unbind`、
  `admin.limits.get/set`、`admin.audit.list`、`admin.state.version`；
- 审计：写操作在内存环形缓冲（上限 4096）里追加 `{ts,actor,action,target,detail}`，
  `admin.audit.list` 可读；`api_key` 一律脱敏。

**本版未实现（返回 `UNSUP` 或按文档缺省处理，调用方需知）**：

Web 控制台对这些操作显示未实现提示（`UNSUP`），不伪造数据。

| 项 | 说明 |
|---|---|
| `Mcp-Session-Id` 响应回显 | 请求头可带（被忽略），响应不会回写（`air.http.http_reply` 暂无附加响应头接口） |
| 429 + `-32029` | MCP 层没有独立限流器；登录限速只在 `POST /auth/login`（HTTP 429） |
| `admin.stats` / `admin.usage.list` / `admin.cluster.nodes` | 注册表行存在但执行器为 `A_NONE` → 业务 `UNSUP`（cluster 心跳文件已写，读侧未接） |
| `admin.provider.probe` / `admin.state.reload` | 同上（`UNSUP`） |
| `user.models` / `user.usage` | 同上（`/v1/models` 已可用） |
| 审计持久化进 State | 受 `state_json.c6` 行数预算限制，当前是进程内环形；重启后丢失 |
| `admin.provider.delete --force` | 签名未带 force；有绑定时一律 `CONFLICT` |
| 用量快照落盘 | `openai_flush_usage` 仍为空实现；`usage/<node>.json` 待接 |
