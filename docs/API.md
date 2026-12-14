# 数据面 API（OpenAI 兼容）

> 管理面只有 MCP（见 [MCP.md](MCP.md)）；内置 Web 控制台只是 MCP 与数据面的
> 浏览器客户端（见 [WEB.md](WEB.md)）。本文件描述**推理数据面**、登录、运维
> 端点与 Web 控制台静态资源。
> 所有转发语义是「客户端 ↔ 供应商等价路径」：除 `model` 名与鉴权头外不改报文。

## 1. 通用

- 基址：`http://<node>:8787`（TLS 在 Ingress/LB 终止，见 DESIGN §13）；
- 认证：`Authorization: Bearer <JWT>` 或 `Authorization: Bearer sk-air-<32hex>`；
- 请求体上限 `limits.max_request_bytes`（默认 16 MiB），超限 `413`；
- 请求头上限 16 KiB、最多 64 个头字段，超限 `431` / `400`；
- 每个响应带 `X-Request-Id`（16 hex）；转发成功的响应另带
  `X-Air-Model`（对外模型名）与 `X-Air-Provider`（供应商 id）；
- 错误统一 OpenAI 形状：

```json
{"error":{"message":"...","type":"invalid_request_error","param":null,"code":"..."}}
```

| 网关状态 | type | code 示例 | 何时 |
|---|---|---|---|
| 400 | `invalid_request_error` | `bad_json` / `bad_request` | 报文/参数坏 |
| 401 | `authentication_error` | `invalid_token` / `missing_token` | 未认证/令牌坏 |
| 403 | `permission_error` | `forbidden` | 角色/scope 不够 |
| 404 | `invalid_request_error` | `model_not_found` | 模型未注册 |
| 402 | `insufficient_quota` | `quota_exceeded` | 用户额度用尽 |
| 429 | `rate_limit_error` | `too_many_requests` | RPS/并发超限 |
| 502 | `upstream_error` | `upstream_unreachable` | 全部候选失败 |
| 503 | `service_unavailable` | `no_provider` / `provider_cost_capped` / `draining` | 无可用供应商/排空中 |
| 504 | `upstream_timeout` | `upstream_timeout` | 上游超时 |

上游 4xx 原样透传（保留 body/状态码/`Retry-After`）；上游 429/5xx 先尝试
故障转移，全部失败才把**最后一个**上游响应或 502 返回。

## 2. `POST /auth/login`

```json
{"email":"alice@example.com","password":"..."}
```

→ `200`

```json
{"token":"<JWT>","token_type":"Bearer","expires_in":86400,
 "email":"alice@example.com","role":"user"}
```

- 口令校验：`md5(alt||password)`（每用户 alt，缺省用全局 alt），常数时间比较；
- 失败一律 `401 {"error":{"message":"invalid credentials","type":"authentication_error","code":"invalid_credentials"}}`；
- 每 email 每节点 10 次/分钟，连续 5 次失败退避 30s → `429`；
- 登录成功不返回口令摘要、不返回 alt。

## 3. `GET /v1/models`

→ `200`

```json
{"object":"list","data":[
  {"id":"gpt-4o","object":"model","created":1734000000,"owned_by":"airouter"}
]}
```

只列当前用户可用（模型 `enabled` 且至少一家绑定健康）的模型；
`created` 是 State 的 `updated_ms/1000`；顺序按名字升序（稳定）。

## 4. `POST /v1/chat/completions`

请求体按 OpenAI Chat Completions 原样接收（`messages`、`temperature`、
`tools`、`response_format` 等都不校验、不改写），网关只做四件事：

1. 顶层 `"model"` 解析 → 路由；未注册 → `404 model_not_found`；
2. 顶层 `"stream":true` → 流式透传；否则整包透传；
3. 重写 `model` 字段为供应商的 `models[].upstream`（相同则不重写、零拷贝）；
4. 换鉴权头为供应商 `api_key`，删 hop-by-hop 头，注入供应商自定义头。

响应：

- 非流式：状态码/`Content-Type`/body 原样；`usage` 若存在则计量；
- 流式（`text/event-stream`）：**逐块透传**，不改事件、不聚合、不补帧；
  `data: [DONE]` 原样；客户端断开时立即关闭上游连接（不回收）；
- 上游 `Transfer-Encoding: chunked` → HTTP/1.1 客户端用 chunked 透传；
  HTTP/1.0 客户端退化为 `Connection: close` 原始流。

## 5. `POST /v1/responses`

语义与 §4 完全一致（同一套转发泵、同一套错误映射），仅上游路径不同：

| 对外路径 | 上游路径 |
|---|---|
| `/v1/chat/completions` | `<base_url>/v1/chat/completions` |
| `/v1/responses` | `<base_url>/v1/responses` |

`base_url` 末尾已含 `/v1` 时不重复拼接。`stream:true` 时 Responses 的
事件流（`response.created` / `response.output_text.delta` …）同样逐字节透传。

## 6. 运维端点（非管理面）

| 路径 | 认证 | 说明 |
|---|---|---|
| `GET /healthz` | 无 | 存活：进程能响应即 `200 {"ok":true,"role":"<role>","version":"0.1.0","node_id":"...","state_version":N,"draining":false}`（排空时仍 200，`draining` 变 true） |
| `GET /readyz` | 无 | 就绪：`200`；排空中（`reason=draining`）或 State 未装载 `503` |
| `GET /version` | 无 | `{name,version,role,node_id,pid,started_ms,state_version,workers}` |
| `GET /metrics` | 无 | Prometheus 文本（见 DESIGN §11.6） |

## 7. Web 控制台静态资源

内置 Web 控制台的静态资源，不新增 REST 管理端点（控制台只调用
`/auth/login`、`/v1/*`、`/mcp`、`/admin/mcp`、`/healthz` 等现有接口，详见
[WEB.md](WEB.md)）：

| 路径 | 方法 | 说明 |
|---|---|---|
| `/`、`/ui`、`/ui/`、`/ui/index.html` | GET | 同一份 `index.html`（`text/html; charset=utf-8`） |
| `/ui/css/*`、`/ui/js/*`、`/ui/vendor/*` | GET | 内嵌静态资源（Bootstrap 5.3.3 + 自定义 CSS/JS，正确 `Content-Type`；启动期解压到只读内存，无 CDN） |
| 其他 `/ui/...` | GET | `404`（未知路径与 `..` / `%2e` 等越界路径均拒绝） |

- GET-only：对上述路径的 `POST` 等非 GET 请求 → `405`；
- 无需认证（登录页本身需要）；排空期间静态 UI 仍可访问（与探针同级），
  数据面与 MCP 仍按排空返回 `503`；
- 资源清单（17 项）、前端契约与安全约束见 [WEB.md](WEB.md)。

## 8. 示例

```sh
# 登录
JWT=$(curl -s -X POST http://127.0.0.1:8787/auth/login \
  -H 'content-type: application/json' \
  -d '{"email":"alice@example.com","password":"..."}' | jq -r .token)

# 非流式
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","messages":[{"role":"user","content":"hi"}]}'

# 流式（逐块到达）
curl -sN http://127.0.0.1:8787/v1/chat/completions \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","stream":true,"messages":[{"role":"user","content":"hi"}]}'

# Responses API
curl -sN http://127.0.0.1:8787/v1/responses \
  -H "authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d '{"model":"gpt-4o","input":"hi","stream":true}'
```
