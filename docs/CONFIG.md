# 配置参考

> 两层配置：**节点配置**（进程启动参数，env/argv）与 **State 文档**（运行期
> 可变，存 Store，MCP 管理）。节点配置改了要重启；State 改了所有节点在
> `state_poll_ms` 内生效。

## 1. 节点配置（argv / env）

优先级：argv > env > 内置默认值。所有参数都有 env 形式，便于容器化。

| 参数 | env | 默认 | 说明 |
|---|---|---|---|
| `--listen ADDR` | `AIR_LISTEN` | `0.0.0.0:8787` | 监听地址（IPv4/IPv6 字面量或 `localhost`） |
| `--workers N` | `AIR_WORKERS` | `min(cpu,8)`，上限 16 | 事件循环线程数；每线程一个 `SO_REUSEPORT` 监听 |
| `--backlog N` | `AIR_BACKLOG` | `1024` | `listen(2)` backlog |
| `--max-conns N` | `AIR_MAX_CONNS` | `10000` | 进程级并发连接上限（16..1000000）；同时决定定时器槽数（取 `min(max_conns, fd预算/2)`）。与 State 里 per-provider 的同名字段无关 |
| `--nofile N` | `AIR_NOFILE` | `0`＝自动 | fd 软限目标；`0` 时按 `max_conns*2+256`（下限 4096）折算，启动期 `setrlimit` 抬软限（受硬限约束），抬不到只告警不退出 |
| `--no-reuseport` | `AIR_NO_REUSEPORT` | 开 | 关掉 `SO_REUSEPORT`（调试单监听时用） |
| `--store file\|redis` | `AIR_STORE` | `file` | 共享状态后端 |
| `--dir PATH` | `AIR_DIR` | `/var/lib/airouter`（容器内 `/data`） | 文件后端目录 |
| `--state-file PATH` | `AIR_STATE_FILE` | `<dir>/state.json` | 文件后端主文档 |
| `--redis ADDR` | `AIR_REDIS` | `127.0.0.1:6379` | Redis 地址 |
| `--redis-pass PASS` | `AIR_REDIS_PASS` | 空 | Redis AUTH |
| `--redis-db N` | `AIR_REDIS_DB` | `0` | Redis SELECT |
| `--node-id ID` | `AIR_NODE_ID` | `hostname-pid` | 集群心跳/用量快照标识；心跳文件名只收 `[A-Za-z0-9._-]`，非法则跳过心跳并告警 |
| `--role NAME` | `AIR_ROLE` | `leader` | 节点角色（`[A-Za-z0-9_-]{1,32}`），进 `/healthz`、`/version` 与心跳；当前仅作标识，不做 leader 选举 |
| `--log-level L` | `AIR_LOG_LEVEL` | `info` | `error|warn|info|debug` |
| `--max-request-bytes N` | `AIR_MAX_REQUEST_BYTES` | `16777216` | 取与 State 的同名上限的较小值（CLI 为进程级硬上限，启动期在读 State 前生效） |
| `--state-poll-ms N` | `AIR_STATE_POLL_MS` | `2000` | State 版本轮询间隔 |
| `--usage-flush-ms N` | `AIR_USAGE_FLUSH_MS` | `10000` | 用量快照落盘间隔 |
| `--admin-email E` | `AIR_BOOT_EMAIL` | `admin@local` | **仅首次引导**的超管 email |
| `--admin-password P` | `AIR_BOOT_PWD` | 随机并打印一次 | **仅首次引导**的超管口令 |
| `--check` | — | 关 | 只加载配置与 State 并打印摘要，不监听 |
| `--version` | — | — | 打印版本并退出 |
| `--help` | — | — | 帮助 |

约定：

- `--admin-*` 只在 Store **为空**时使用；Store 已有 State 时忽略（不覆盖口令）；
- 引导口令没显式给时，生成 24 字符随机串打印到 **stderr**，且只打印一次；
- `--check` 的退出码：0 正常、2 配置错、3 Store 打不开/State 解析失败；
- `AIR_GRACE_MS`（**没有**对应 CLI 参数）：`SIGTERM`/`SIGINT` 后等待在飞请求
  完成的上限毫秒，默认 `30000`；非正整数/非法值回落默认，上限 `3600000`；
- 心跳：每 5s 原子写 `<dir>/files/nodes/<node-id>.json`（临时文件 + rename），
  内容 `{node_id, role, addr, started_ms, inflight, rps, state_version, age_ms}`；
  优雅退出时删除该文件。写失败只告警一次，不影响服务。

## 2. State 文档

完整示例见 [DESIGN.md](DESIGN.md) §4。这里只列**默认值与边界**。

### 2.1 `auth`

| 字段 | 类型 | 默认 | 边界 |
|---|---|---|---|
| `jwt_secret_b64` | string | 引导时 32 字节随机 | base64，解出必须 ≥32 字节 |
| `jwt_issuer` | string | `airouter` | 1..64 字节 |
| `jwt_ttl_s` | int | `86400` | 300..2592000 |
| `pwd_alt` | string(hex) | 引导时 16 字节随机 | 32 hex；用户 `pwd_alt` 为空时用它 |

### 2.2 `limits`

| 字段 | 默认 | 边界 | 语义 |
|---|---|---|---|
| `per_user_rps` | `20` | 0..100000（0=不限） | 每用户每秒请求数（每节点桶） |
| `global_rps` | `0` | 0..1000000（0=不限） | 每节点全局限速 |
| `per_user_inflight` | `64` | 1..4096 | 每用户同时在飞请求 |
| `user_quota_micro` | `0` | ≥0（0=不限） | 每用户累计成本上限（微美元） |
| `max_request_bytes` | `16777216` | 1024..268435456 | 请求体上限 |
| `max_attempts` | `3` | 1..8 | 故障转移最多候选数 |

### 2.3 `users[]`

| 字段 | 必填 | 说明 |
|---|---|---|
| `uid` | 输出 | 单调递增，创建时分配 |
| `email` | ✓ | 归一化小写，唯一，≤254 字节 |
| `name` | | ≤64 字节 |
| `role` | ✓ | `user|admin|superadmin`（默认 `user`） |
| `enabled` | ✓ | 1/0 |
| `pwd_alt` | | 32 hex；空 = 用 `auth.pwd_alt` |
| `pwd_md5` | ✓ | 32 hex，`md5(alt_ascii||password)` |
| `created_ms` | 输出 | Unix 毫秒 |
| `quota_micro` | | 覆盖全局 `user_quota_micro`（0=用全局） |
| `note` | | ≤256 字节 |

口令规则（创建/重置时校验）：8..128 字节、非空、不等于 email、不含 NUL。

### 2.4 `keys[]`

| 字段 | 说明 |
|---|---|
| `id` | 单调递增 |
| `email` | 归属用户，必须存在 |
| `name` | ≤64 字节 |
| `prefix` | `sk-air-` + 8 hex，唯一 |
| `sha256` | 完整 key 的 sha256（64 hex） |
| `scopes` | `infer` / `self` / `admin` 的逗号分隔子集 |
| `enabled` | 1/0 |
| `created_ms` / `expires_ms` | 0 = 不过期 |

### 2.5 `providers[]`

| 字段 | 默认 | 说明 |
|---|---|---|
| `id` | — | `[a-z0-9._-]{1,64}`，唯一 |
| `kind` | `openai` | 目前只支持 `openai` |
| `base_url` | — | `http(s)://host[:port][/path]`，可带 `/v1` |
| `api_key` | — | 上游密钥；MCP 返回时脱敏 |
| `sni` | 空 | 空 = 用 `base_url` 的 host |
| `pin_sha256` | 空 | 叶证书 DER 的 sha256（hex64），非空即强制 pin |
| `tls_verify` | `0` | 0=链结构；1=链结构+有效期+主机名（签名始终不验，见 DESIGN §13） |
| `enabled` | `1` | 0 = 不参与路由 |
| `timeout_ms` | `300000` | 1000..1800000 |
| `first_byte_ms` | `120000` | 500..600000 |
| `max_conns` | `128` | 1..2048（每 worker 池上限） |
| `weight` | `100` | 1..1000 |
| `priority` | `0` | 0..100，**大者优先** |
| `cost_cap_micro` | `0` | 0=不限；达到后剔除 |
| `headers` | `{}` | 追加到上游请求的头 |

### 2.6 `models[]`

| 字段 | 默认 | 说明 |
|---|---|---|
| `name` | — | 对外模型名，唯一，≤128 字节 |
| `upstream` | = `name` | 发给供应商的模型名 |
| `kind` | `chat` | `chat|responses`（仅用于 `/v1/models` 标注与文档） |
| `enabled` | `1` | 0 = 不出现在列表、不可路由 |
| `bindings[]` | — | 至少 1 条才可路由；最多 16 条 |
| `bindings[].provider` | — | 必须存在于 `providers[]` |
| `bindings[].weight` | `100` | 1..1000 |
| `bindings[].priority` | `0` | 0..100，大者优先 |

## 3. Store 布局

### 3.1 文件后端（`store=file`）

```
<dir>/
├── state.json            # State 文档（原子写：tmp + fsync + rename）
├── state.lock            # flock 串行化 + CAS 版本校验
└── files/
    ├── nodes/<node-id>.json     # 心跳（每 5s 覆盖，TTL 15s 由读取方判 stale；
    │                            #   role/addr/started_ms/inflight/rps/state_version）
    └── usage/<node-id>.json     # 用量快照（每 usage_flush_ms 覆盖）
```

权限：`<dir>` 0700；文件 0600。多节点共享盘（NFS/RWX）时必须支持
`flock` 与 `rename` 原子性（本项目按 POSIX 语义假定）。

### 3.2 Redis 后端（`store=redis`）

| 键 | 类型 | TTL | 内容 |
|---|---|---|---|
| `air:state` | string | 无 | State 文档 |
| `air:version` | string | 无 | 版本号（十进制） |
| `air:lock` | string | 5s | CAS 粗锁（`SET NX PX`） |
| `air:file:<name>` | string | 无 | `files/` 映射（心跳/用量） |
| `air:node:<id>` | string | 15s | 心跳 |

## 4. 示例

### 4.1 单机（file）

```sh
./airouter --listen 0.0.0.0:8787 --workers 8 --dir /var/lib/airouter \
           --admin-email admin@example.com --admin-password 'long-random-pass'
```

### 4.2 集群（redis，3 节点）

```sh
# 三台各跑一条（node-id 不同）
./airouter --listen 0.0.0.0:8787 --workers 8 --store redis \
           --redis 10.0.0.10:6379 --redis-pass "$REDIS_PASS" --node-id node-1
```

### 4.3 只用 MCP 改配置

```sh
# 供应商
curl -s -X POST http://127.0.0.1:8787/admin/mcp -H "authorization: Bearer $JWT" \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,
  "method":"tools/call","params":{"name":"admin.provider.upsert","arguments":{
  "id":"openai-main","base_url":"https://api.openai.com","api_key":"sk-..."}}}'

# 模型 + 绑两家（多对多）
curl -s -X POST ... -d '{"jsonrpc":"2.0","id":2,"method":"tools/call",
  "params":{"name":"admin.model.upsert","arguments":{"name":"gpt-4o","upstream":"gpt-4o"}}}'
curl -s -X POST ... -d '{"jsonrpc":"2.0","id":3,"method":"tools/call",
  "params":{"name":"admin.bind","arguments":{"model":"gpt-4o","provider":"openai-main","weight":100,"priority":10}}}'
curl -s -X POST ... -d '{"jsonrpc":"2.0","id":4,"method":"tools/call",
  "params":{"name":"admin.bind","arguments":{"model":"gpt-4o","provider":"azure-eu","weight":50,"priority":0}}}'
```
