# airouter 详细设计

> 状态：现行 · 语言：C6（c6c 0.7.0 + 运行时 v2） · 部署：单文件静态 ELF（默认 native 后端；`make release-c99` 为同工具链备用/对照）
> 相关：[AGENTS.md](../AGENTS.md) · [TODO.md](../TODO.md) · [MCP 工具表](MCP.md) · [Web 控制台](WEB.md)

## 1. 目标与非目标

### 1.1 目标（逐条对应用户需求）

| # | 需求 | 设计落点 |
|---|---|---|
| R1 | 兼容 OpenAI 的 chat / responses **HTTPS 转发** | 数据面 `/v1/chat/completions`、`/v1/responses`；上游用异步 TLS 1.3 客户端 |
| R2 | 模型:供应商**多对多** | `models[].bindings[]`，一个模型挂 N 家，一家挂 N 个模型 |
| R3 | 对外**只用 MCP 接口**（管理面） | `POST /mcp`（用户面）、`POST /admin/mcp`（超管面）；无 REST 管理端点。内置 Web 控制台（`/ui/`，见 [WEB.md](WEB.md)）只是 MCP 与数据面的浏览器客户端，静态资源内嵌，不新增管理 REST |
| R4 | 分**超级管理员**接口 | 独立路径 + 独立 scope 校验；超管工具只挂 `/admin/mcp` |
| R5 | 多用户 | users/keys 存 State，按 email 唯一；每用户配额、RPS、并发 |
| R6 | 高并发，**≥ 直连 95%** | 每 worker 一个 async 事件循环 + SO_REUSEPORT；热路径零分配；上游 keep-alive 池；见 §9 |
| R7 | 注册由**管理员**开；邮箱即用户名 | 无自注册；`admin.user.create` 创建；`/auth/login` 用 email |
| R8 | **md5(alt+pwd)** 登录 | 每用户随机 `pwd_alt`（缺省用全局 alt），存 `md5_hex(alt||pwd)` |
| R9 | 支持 **JWT** | HS256，claims: sub/uid/role/iss/iat/exp/jti；每 worker 令牌缓存 |
| R10 | 用 C6 **异步编程** | 语言级 `async`/`await c6_io`/`co`/`task`，见 §3 |
| R11 | **静态二进制** | debug / release 默认 = native x86 后端（静态 ELF）；`make release-c99` = C99 后端 + `gcc -O2 -static`（同一对工具链，备用/对照） |
| R12 | **大规模集群** | 节点无状态；State 在共享 Store（file/redis），版本轮询 + CAS 写入；心跳/排空/指标；见 §11 |

### 1.2 非目标（本期明确不做）

- 不做 HTTP/2 入站、不做 WebSocket 隧道（OpenAI 兼容面用 HTTP/1.1 足够）；
- 不做计费结算/支付，只做用量计量与配额执行；
- 不做供应商插件子进程（上游就是 HTTPS 端点）；
- 不做请求内容录制（只留计数与可选审计）；
- 不做进程内 TLS 入站（见 §13 限制，TLS 在 LB/Ingress 终止）；
- 不新增 REST 管理端点：内置 Web 控制台（`/ui/`）只作为 MCP 与数据面的
  浏览器客户端（见 [WEB.md](WEB.md)）。

## 2. 事实基线（C6 0.7.0 + 运行时 v2，都已在源码/文档核对）

| 能力 | 现状 | 我们的用法 |
|---|---|---|
| `async/await/co/task` + `c6_io` | 无栈协程 + epoll，单线程事件循环 | 每连接一个协程，每 worker 一线程 |
| `spawn` | pthread，启动即返回 | 只在启动期起 worker / 后台线程 |
| `std.net.http` | 零分配请求/响应解析 | 入站请求行 + 头解析；响应头解析也可复用 |
| `std.net.httpd` | **一次连接一个请求**（响应带 `Connection: close`） | 不用它，自写 keep-alive 状态机 |
| `std.net.tcp` | 阻塞式 POSIX 薄封装 | 只用其工厂做 `socket/bind/listen/connect`，读写走 `read/send` |
| `std.net.tlsclient` | TLS 1.3 客户端，**阻塞**、仅 ChaCha20、只做链结构校验 | 不用；按它的协议顺序写异步版 `air.up` |
| `std.net.quictls` / `tlsrec` / `x25519` / `tlskdf` | 握手消息、记录层、密钥交换、密钥调度 | **复用**，拼异步 TLS |
| AES-GCM 套件 | `tlsrec` 只实现 ChaCha20-Poly1305 | 只报 ChaCha20；主流供应商均支持 TLS1.3-ChaCha20 |
| 证书**签名**验证 | std 无 RSA/ECDSA 验签 | 链结构校验 + 可选 `pin_sha256`；见 §13 |
| 入站 TLS 服务端 | **没有** | LB/Ingress 终止 TLS；二进制只听私网 HTTP |
| `std.data.jwt` | 只验签（HS256/384/512），不签发、不校验 exp | 复用验签；签发与 claims 校验自己补 |
| `std.data.json` | Arena DOM，严格 RFC 8259 | 配置/State/MCP 参数解析 |
| `std.container.map` | 键必须 **POD 按字节比较** | `Str` 不能当键 → 自研只读 `strmap`（§3.2） |
| `std.encoding.{md5,sha256,base64,random}` | 齐备 | 口令摘要、key 摘要、JWT、随机 |
| `std.net.redis` | 只有 RESP 编解码 | 自写最小 Redis 客户端（GET/SET/DEL/EXPIRE/INCRBY/锁） |
| 超时/定时 | `await` 只能等 fd | 自研 `air.timer` reaper 线程（`shutdown(fd)` 唤醒） |
| C99 后端 | 支持 async/spawn/module/interface（async 帧已由 c6c `7099dcb` 补齐）；**不支持内联汇编** | `make release-c99` 走它（备用/对照，门禁仍按 native）→ 全仓禁止 `__asm__` |

## 3. 总体架构

```
                       ┌───────────── 客户端（OpenAI SDK / agent）─────────────┐
                       │  Authorization: Bearer <JWT|sk-air-...>              │
                       ▼                                                      ▼
              ┌──────────────────┐                              ┌──────────────────────┐
              │  POST /v1/*      │  数据面                       │ POST /mcp            │ 控制面（普通用户）
              │  chat/responses  │                              │ POST /admin/mcp      │ 控制面（超管）
              └────────┬─────────┘                              └──────────┬───────────┘
                       │                                                   │
   ┌───────────────────▼───────────────────────────────────────────────────▼──────────┐
   │ air.app  (组装根: accept_loop → serve_conn → route switch → handler)              │
   │   每个 worker 线程一个 __c6_co_run() 事件循环；SO_REUSEPORT 各自监听              │
   ├───────────────┬───────────────┬───────────────┬───────────────┬──────────────────┤
   │ air.http      │ air.auth      │ air.openai    │ air.mcp       │ air.cluster      │
   │ 报文/流式原语 │ JWT/key/RBAC  │ 转发泵/错误   │ JSON-RPC/工具 │ 线程/轮询/指标   │
   ├───────────────┴───────┬───────┴───────┬───────┴───────────────┴──────────────────┤
   │ air.reg 路由/熔断      │ air.up 上游   │ air.admin 变更+审计                      │
   │ 优先级+权重+故障转移   │ 池/TLS/流式   │ 唯一写 State 的路径                      │
   ├───────────────────────┴───────────────┴──────────────────────────────────────────┤
   │ air.state 不可变快照（引用计数） + air.state_json 编解码 + air.store 抽象         │
   ├──────────────────────────────────────┬───────────────────────────────────────────┤
   │ FileStore（默认，单机/共享盘）        │ RedisStore（集群；RESP 最小客户端）       │
   └──────────────────────────────────────┴───────────────────────────────────────────┘
                       ▲                                       ▲
                       │ 版本轮询 / CAS 写 / 心跳              │ 上游 HTTPS（TLS1.3-ChaCha20）
              ┌────────┴────────┐                    ┌─────────┴─────────┐
              │ 其他 airouter 节点 │                   │ OpenAI / 兼容供应商 │
              └──────────────────┘                    └───────────────────┘
```

### 3.1 冷热分层

- **热路径**（每请求）：`app_serve_conn` → `air.http` 解析 → `air.auth` 校验（令牌缓存命中
  时为一次哈希 + 比较）→ `air.reg` 选路（strmap 查模型 + 原子健康表）→ `air.up` 发请求 →
  字节透传。全程零 `malloc`（连接自带缓冲）、零日志、零 JSON 全量解析。
- **温路径**（登录、MCP 工具、管理）：`std.data.json` + `Arena` 解析，允许分配。
- **冷路径**（启动/轮询/刷盘）：State 编解码、Store CAS、用量快照、心跳。

### 3.2 为什么需要 `strmap`

`std.container.map` 的键按 `sizeof(K)` 字节 `memcmp` 比较；`Str` 是
`{char *data; int len}`，两个内容相同的 `Str` 指针不同 → 不能当键。
State 里所有名字（email、provider id、model 名、key 前缀）都在**同一块 Arena**
里，因此可以做一个**只读索引**：`strmap_build(keys, n)` 建 FNV-1a 开放寻址表，
槽里存下标；查询时按哈希找槽、再用 `str_eq` 比内容。构建在 State 装载时一次，
查询 O(1) 且零分配。这不是「重复造 std 的轮子」，是 std 容器键类型限制下的
必要补充（AGENTS.md §0.1 已登记为豁免）。

### 3.3 并发模型

- 进程启动 → `spawn` N 个 worker（默认 `min(cpu_count, 8)`）；每个 worker
  自己 `socket/bind/listen`（`SO_REUSEPORT`）+ 自己 `__c6_co_run()`；
- 共享数据只有：原子计数器、State 指针与引用计数、健康表、reaper 的 deadline 表；
- 每 worker 一个上游连接池（`air.up`），池按 `provider_idx` 分桶，空闲连接
  最多 `max_conns`，超过一半空闲超过 60s 关闭；
- 后台线程（各一个）：state poller（每 `state_poll_ms` 查版本）、reaper
  （每 100ms 扫 deadline）、usage flusher（每 `usage_flush_ms` 落盘）。

## 4. 数据模型（State 文档，Store 里唯一的一份真相）

`State` = 运行期全部可变配置与账号。**不可变快照**语义：读者拿引用，写者
克隆 + CAS + 安装（§6.3）。

```json
{
  "version": 7,
  "updated_ms": 1734000000000,
  "auth": {
    "jwt_secret_b64": "32字节随机数的base64",
    "jwt_issuer": "airouter",
    "jwt_ttl_s": 86400,
    "pwd_alt": "全局缺省盐(32 hex)"
  },
  "limits": {
    "per_user_rps": 20,
    "global_rps": 0,
    "per_user_inflight": 64,
    "user_quota_micro": 0,
    "max_request_bytes": 16777216,
    "max_attempts": 3
  },
  "users": [{
    "uid": 1,
    "email": "alice@example.com",
    "name": "Alice",
    "role": "user",
    "enabled": 1,
    "pwd_alt": "每用户随机盐(32 hex)",
    "pwd_md5": "md5(alt_ascii||password) 的 32 hex",
    "created_ms": 1734000000000,
    "quota_micro": 0,
    "note": ""
  }],
  "keys": [{
    "id": 1,
    "email": "alice@example.com",
    "name": "laptop",
    "prefix": "sk-air-1a2b3c4d",
    "sha256": "完整 key 的 sha256 hex",
    "scopes": "infer,self",
    "enabled": 1,
    "created_ms": 1734000000000,
    "expires_ms": 0
  }],
  "providers": [{
    "id": "openai-main",
    "kind": "openai",
    "base_url": "https://api.openai.com",
    "api_key": "sk-...",
    "sni": "",
    "pin_sha256": "",
    "tls_verify": 0,
    "enabled": 1,
    "timeout_ms": 300000,
    "first_byte_ms": 120000,
    "max_conns": 128,
    "weight": 100,
    "priority": 0,
    "cost_cap_micro": 0,
    "headers": {"OpenAI-Beta": "responses=v1"}
  }],
  "models": [{
    "name": "gpt-4o",
    "upstream": "gpt-4o-2024-11-20",
    "kind": "chat",
    "enabled": 1,
    "bindings": [
      {"provider": "openai-main", "weight": 100, "priority": 0},
      {"provider": "azure-eu",   "weight": 50,  "priority": 1}
    ]
  }]
}
```

约定：

- `role` ∈ `user|admin|superadmin`；`admin` 可管用户但不能改供应商/模型（见 §10）；
- `pwd_md5 = md5_hex(ascii(pwd_alt) ++ password_bytes)`；`pwd_alt` 空则用
  `auth.pwd_alt`；登录时两段都按字节直接喂 `std.encoding.md5`；
- `prefix` = `sk-air-` + key 随机部分前 8 hex，全局唯一（创建时冲突重试）；
- `scopes` 逗号分隔：`infer`（可调 /v1）、`self`（可用 /mcp 自助工具）、
  `admin`（可用超管的只读工具，不给写）；
- `base_url` 允许带或不带 `/v1`：拼路径时若末尾是 `/v1`（或以 `/v1/` 结尾）
  就原样拼，否则补 `/v1`；
- `tls_verify`：0=只做链结构校验（默认），1=同上并校验有效期/主机名
  （签名仍不验证，见 §13）；`pin_sha256` 非空时额外比对叶证书 DER 的 SHA-256；
- 未知字段容忍（前向兼容），非法字段值一律拒绝整份文档。

## 5. 模块与冻结接口

模块名 = 路径，全部在 `src/air/`。以下签名是**跨 worker 合同**，实现可以加
私有函数，但不能改这些签名（改合同必须先改本文件并通知）。

### 5.1 `air.base`（`src/air/base.c6`）

```c
#define AIR_VERSION "0.1.0"
#define AIR_MAX_HEAD 16384
#define AIR_MAX_TMP  4096

enum Role { ROLE_ANON = 0, ROLE_USER = 1, ROLE_ADMIN = 2, ROLE_SUPERADMIN = 3 };
enum IdentKind { IDENT_NONE = 0, IDENT_USER = 1, IDENT_KEY = 2 };
enum Error { OK = 0, INVAL = 1, NOMEM = 2, NOTFOUND = 3, DENIED = 4,
             CONFLICT = 5, UNSUP = 6, IO = 7, PARSE = 8, LIMIT = 9,
             EXPIRED = 10, STATE = 11 };

struct Identity {
    int kind;        /* IdentKind */
    int role;        /* Role */
    Str email;       /* 视图：调用方持有 StateRef 期间有效 */
    Str key_prefix;
    i64 key_id;      /* -1 */
    i64 user_idx;    /* State.users 下标，-1 */
    i64 exp_ms;      /* JWT 过期；0 = 无 */
};

int  role_parse(Str s);           /* 1..3，未知 -1 */
Str  role_name(int role);         /* 静态串 */
i64  air_now_ms(void);
i64  air_mono_ms(void);
void air_rand_bytes(void *dst, int n);
u64  air_rand64(void);
```

### 5.2 `air.util`（`src/air/util.c6`）

```c
struct Buf { char *p; int len; int cap; };
int!error buf_init(Buf *b, int cap);
void      buf_free(Buf *b);
int!error buf_put(Buf *b, const void *src, int n);
int!error buf_puts(Buf *b, Str s);
int!error buf_putc(Buf *b, int ch);
void      buf_reset(Buf *b);
Str       buf_str(Buf *b);          /* 视图 */

int str_eq(Str a, Str b);
int str_ieq(Str a, Str b);
int str_eq_ct(Str a, Str b);        /* 常数时间 */
int str_prefix(Str s, Str p);
Str str_trim(Str s);
int str_find_from(Str s, Str needle, int from);
int str_to_i64(Str s, int *ok);
int hex_encode(const void *p, int n, char *out, int cap);
int hex_decode(Str s, void *out, int cap);

struct StrMap { int *slots; int cap; int n; Str *keys; int nkeys; };
int!error strmap_build(StrMap *m, Str *keys, int nkeys);  /* keys 指向长生命周期内存 */
int       strmap_get(StrMap *m, Str key);                  /* 下标 / -1 */
void      strmap_free(StrMap *m);

int json_scan_str(Str body, Str key, Str *out);   /* 顶层 "k":"v"，1 找到 */
int json_scan_bool(Str body, Str key, int *out);
int json_escape_into(Str raw, char *dst, int cap);

void log_init(Str level);
void log_emit(int level, Str mod, Str msg);   /* 0=err 1=warn 2=info 3=debug */
int  log_level(void);
```

### 5.3 `air.cfg`（`src/air/cfg.c6`）

```c
struct Cfg {
    Str listen;            /* 0.0.0.0:8787 */
    int workers;           /* 0 = auto */
    int backlog;
    int reuseport;
    Str store_kind;        /* file | redis */
    Str dir;
    Str state_file;
    Str redis_addr, redis_pass;
    int redis_db;
    Str node_id;
    Str log_level;
    i64 max_request_bytes;
    i64 state_poll_ms;
    i64 usage_flush_ms;
    Str boot_email, boot_password;
    int show_help, show_version, check_only;
};
int!error cfg_parse(int argc, char **argv, Cfg *out);
void     cfg_help(void);
```

### 5.4 `air.store` / `air.store_redis`

```c
interface Store {
    int!error load(Buf *out, i64 *version);
    int!error save(Str doc, i64 base_version, i64 *new_version);
    int!error read_file(Str name, Buf *out);
    int!error write_file(Str name, Str data);
    int        kind();      /* 0 file, 1 redis */
    void       close();
};

int  store_open(Cfg *cfg, Store *out);   /* 1 成功 */
void store_destroy(Store *s);            /* 内部 free */
```

- FileStore：`<dir>/state.json`；写 = 临时文件 + `fsync` + `rename`；CAS 用
  `<dir>/state.lock`（`flock`）+ 读回 `version` 比对；`read_file/write_file`
  在 `<dir>/files/<name>`，同样原子写。
- RedisStore：键 `air:state`（文档）+ `air:version`；CAS 用
  `SET air:lock <token> NX PX 5000` 粗粒度锁；`files/` 映射 `air:file:<name>`。
  最小命令集：`AUTH/SELECT/PING/GET/SET/DEL/EXPIRE/INCRBY` + `SET NX PX`。

### 5.5 `air.state` / `air.state_json`（`src/air/state.c6`、`state_json.c6`）

结构体见 §4 的字段，C 侧：

```c
struct User { i64 uid; Str email, name, role, pwd_alt, pwd_md5, note;
              int enabled; i64 created_ms, quota_micro; };
struct ApiKey { i64 id; Str email, name, prefix, sha256, scopes;
                int enabled; i64 created_ms, expires_ms; };
struct Bind { Str provider; int weight, priority; };
struct Provider { Str id, kind, base_url, api_key, sni, pin_sha256;
                  Str *hdr_name, *hdr_val; int nhdr;
                  int tls_verify, enabled, max_conns, weight, priority;
                  i64 timeout_ms, first_byte_ms, cost_cap_micro; };
struct Model { Str name, upstream, kind; int enabled;
               Bind *binds; int nbinds; };
struct AuthCfg { Str jwt_secret, jwt_issuer, pwd_alt; i64 jwt_ttl_s; };
struct Limits { int per_user_rps, global_rps, per_user_inflight, max_attempts;
                i64 user_quota_micro, max_request_bytes; };
struct State {
    i64 version, updated_ms;
    AuthCfg auth; Limits lim;
    User *users; int nusers;
    ApiKey *keys; int nkeys;
    Provider *provs; int nprovs;
    Model *models; int nmodels;
    Arena arena; int refs;                       /* 原子 */
    StrMap user_idx, prov_idx, model_idx, key_idx;
};

struct StateRef { State *st; };

int!error state_boot(Store *store, Cfg *cfg);    /* 载入或引导 */
StateRef  state_acquire(void);
void      state_release(StateRef r);
int!error  state_reload(void);                   /* 版本更新则替换（返回 1 换了/0 无变化） */
State    *state_mutable(void);                   /* 克隆；调用方改完 state_commit */
int!error  state_commit(State *next);            /* CAS + 安装；失败 free(next) */
void      state_free(State *st);
int  state_find_user(State *st, Str email);
int  state_find_provider(State *st, Str id);
int  state_find_model(State *st, Str name);
int  state_find_key(State *st, Str prefix);
User *state_user(State *st, int i);
Provider *state_provider(State *st, int i);
Model *state_model(State *st, int i);
i64  state_version(void);

/* state_json.c6 */
int!error state_decode(Str doc, State *out, u8 *arena_buf, int cap);
int!error state_encode(State *st, Buf *out);
int!error state_validate(State *st);
State *state_new_boot(Cfg *cfg, const char *pwd_out, int pwd_cap);
```

### 5.6 `air.auth`

```c
int!error auth_md5_hex(Str alt, Str pwd, char *out33);
int  auth_password_ok(User *u, Str global_alt, Str pwd);
int!error auth_mint_jwt(State *st, User *u, Buf *out);
int  auth_verify_jwt(State *st, Str token, Identity *out);
int  auth_key_lookup(State *st, Str bearer, Identity *out);
int  auth_identify(State *st, Str authorization, Identity *out);  /* 1/0/-1 */
int  auth_allow(const Identity *id, int need_role);
void auth_cache_flush(void);       /* State 版本变化时清 */
async int h_login(void *conn);     /* POST /auth/login */
```

### 5.7 `air.reg`

```c
int reg_resolve(State *st, Str name, int *model_idx);        /* 1 ok, -1 未知 */
int reg_pick(State *st, Model *m, u64 seed, int attempt,
             int *prov_idx, u8 *tried, int ntried_max);      /* 1 选到 */
void reg_note_ok(int prov_idx, i64 latency_ms);
void reg_note_err(int prov_idx, int cls);   /* 0 conn 1 429 2 5xx 3 timeout */
int  reg_health(int prov_idx);              /* 0 closed 1 open 2 half-open */
void reg_reset(void);
int  reg_available(State *st, Model *m);
```

健康表按 `fnv1a(provider.id) % 4096` 定位，条目里存 provider id 的副本用于
碰撞判定；跨 State 重载保持（provider 名字不变就不断链）。

### 5.8 `air.http`

```c
#define HTTP_MAX_HDRS 64
struct Hdr { Str name, value; };
struct Request { Str method, target, path, query, version, host;
                 int nhdrs; Hdr hdrs[HTTP_MAX_HDRS];
                 i64 content_length; int chunked, keep_alive, expect_continue;
                 Str body; u64 id; i64 rx_ms; };
struct HttpConn;

HttpConn *hc_new(int fd, i64 max_body);
void      hc_destroy(HttpConn *c);
void      hc_reset(HttpConn *c);            /* keep-alive 复用，保留缓冲 */
int       hc_fill(HttpConn *c);             /* >0 字节, 0 EOF, -1 错, -2 EAGAIN */
int       hc_parse(HttpConn *c);            /* 1 完整, 0 还要读, -1 坏 */
Request  *hc_req(HttpConn *c);
Str       hc_header(HttpConn *c, Str name);
int       hc_body_len(HttpConn *c);
int       hc_want_stream(HttpConn *c);      /* 顶层 "stream":true */
Str       hc_model(HttpConn *c);            /* 顶层 "model" 值 */
int       hc_fd(HttpConn *c);
void      hc_mark_close(HttpConn *c);

async int http_reply(void *c, int status, Str ctype, Str body);
async int http_reply_json(void *c, int status, Str json);
async int http_reply_error(void *c, int status, Str code, Str msg);
async int http_stream_begin(void *c, int status, Str ctype);
async int http_stream_write(void *c, const void *p, int n);
async int http_stream_end(void *c);
int  http_status_text(int status);
```

### 5.9 `air.timer`

```c
void tmr_init(void);
void tmr_arm(int fd, i64 deadline_ms);  /* 0 解除 */
void tmr_thread_start(void);
void tmr_shutdown(void);
int  tmr_count(void);
```

### 5.10 `air.up`

```c
struct UpHead { int status; Str status_line, headers;
                int chunked, keep_alive; i64 content_length; };

int!error up_connect(StateRef sr, int prov_idx, void **out);
async int up_send(void *u, Str method, Str path, Str headers, Str body);
async int up_read_head(void *u, UpHead *h);          /* 1 ok */
async int up_read_some(void *u, char *dst, int cap); /* >0, 0 EOF, -1 err */
int  up_error_class(void *u);                        /* 0..3，见 reg_note_err */
void up_release(void *u, int reusable);
void up_pool_init(void);
void up_pool_close(void);
```

### 5.11 `air.openai`

```c
async int h_chat(void *conn);
async int h_responses(void *conn);
async int h_models(void *conn);
int  openai_flush_usage(Store *st);   /* 发布本节点用量快照 */
```

### 5.12 `air.admin` / `air.mcp`

```c
/* admin：唯一改 State 的路径；全部内部 state_mutable + state_commit + 审计 */
int!error admin_user_create(Str email, Str name, Str pwd, Str role,
                            i64 quota_micro, i64 *uid);
int!error admin_user_update(Str email, int enabled, Str role, i64 quota,
                            Str note);
int!error admin_user_delete(Str email);
int!error admin_user_reset_pwd(Str email, Str pwd);
int!error admin_key_create(Str email, Str name, Str scopes, i64 expires_ms,
                           Buf *secret_out, i64 *kid);
int!error admin_key_revoke(i64 kid);
int!error admin_provider_upsert(Str json_record);
int!error admin_provider_delete(Str id);
int!error admin_model_upsert(Str json_record);
int!error admin_model_delete(Str name);
int!error admin_bind(Str model, Str provider, int weight, int priority);
int!error admin_unbind(Str model, Str provider);
int!error admin_audit_append(Str actor, Str action, Str target, Str detail);
int!error admin_audit_list(Buf *out, int limit);

async int h_mcp(void *conn);
async int h_admin_mcp(void *conn);
```

### 5.13 `air.cluster` / `air.app`

```c
int!error cluster_run(Cfg *cfg);   /* 阻塞：起 worker、轮询、reaper，收到信号后退出 */
int  cluster_draining(void);
int  cluster_inflight(void);
void cluster_inflight_inc(void);
void cluster_inflight_dec(void);
void cluster_observe(int prov_idx, int status, i64 ms, i64 in_tok, i64 out_tok);
async int h_health(void *conn);
async int h_ready(void *conn);
async int h_metrics(void *conn);
async int h_version(void *conn);

int  app_run(Cfg *cfg);            /* main 唯一入口 */
async int app_serve_conn(void *arg);
```

### 5.14 `air.web` / `air.web_assets`

```c
/* air.web（src/air/web.c6，错误槽 0x6115）：/、/ui、/ui/* 静态资源路由 */
int  web_init(void);                 /* 启动期解压内嵌资源到只读内存；失败 UI 回 503 */
async int h_web(void *conn);         /* GET-only；未知/越界 404；POST → 405 */

/* air.web_assets（src/air/web_assets.c6，错误槽 0x6116，生成物）
   web_assets_load(id, &buf, &len)：启动期 base64 + gzip 解压，malloc 只在启动期 */
```

- 生成物 `src/air/web_assets.c6`、`src/air/web_asset_{boot,core,views1,views2,views3}.c6`
  由 `scripts/gen_web_assets.py` 从 `web/` 生成（views 按行数均衡拆 3 个模块，
  保证每个生成文件 ≤1200 行），**禁止手改**；改前端后跑
  `make web-assets`（`--check` 对应 `make web-assets-check`）；
- `air.app` 新增 `APP_RT_WEB` 路由：`/`、`/ui`、`/ui/*` 为 GET-only，
  排空期间仍可访问；不新增 REST 管理端点，前端只调用现有 MCP 与数据面
  （详见 [WEB.md](WEB.md)）。

## 6. 请求生命周期

### 6.1 数据面（流式 chat）

```
client                app_serve_conn            air.auth        air.openai        air.up          provider
  │ POST /v1/chat/completions (Bearer)                                                     │
  ├────────────────────────►│                                                              │
  │                    await 读头/体                                                         │
  │                         ├─ auth_identify (缓存命中: ~0.2µs) ──►│                        │
  │                         ├─ reg_resolve(model) → model_idx                              │
  │                         ├─ 配额/RPS/inflight 原子检查                                   │
  │                         ├─ 转发泵：up_connect(池命中) ───────────────────────────────►│
  │                         │  重写 model 名/host、删 hop-by-hop 头、注入 provider key      │
  │                         │  await up_send ────────────────────────────────────────────►│
  │                         │  await up_read_head ───────────────────────────────────────│
  │◄── 状态行+头（透传）────┤  http_stream_begin(status, upstream content-type)           │
  │                         │  循环: await up_read_some → http_stream_write（16KiB）       │
  │◄── SSE data: ... ───────┤     （HTTP/1.1 chunked 原样透传，不解析事件）                │
  │◄── data: [DONE] ────────┤                                                            │
  │◄── 0\r\n\r\n ───────────┤  http_stream_end                                            │
  │                         ├─ 计量（usage 存在则累加；无 usage 只计请求/字节）            │
  │                         ├─ 连接保活 / 关闭                                             │
```

要点：

- **请求体必须缓冲完整**再发上游（`Content-Length` 明确），上限
  `limits.max_request_bytes`（默认 16 MiB），超限 413；`Expect: 100-continue`
  先回 `100 Continue`；
- 响应**字节透传**：不改 SSE 事件、不重排、不聚合；chunked 由上游 framing
  原样转给 HTTP/1.1 客户端；对 HTTP/1.0 客户端退化为 `Connection: close` +
  原始字节；
- 上游 `Transfer-Encoding: chunked` 且客户端 HTTP/1.1 → 直接透传分块流，
  **不解析 chunk 边界**（最省 CPU，且天然支持 SSE 首字节刷新）；
- 上游 `Content-Length` → 客户端用同值 `Content-Length`；
- 只有「上游不可用 / 429 / 5xx / 连接失败」才故障转移（下一供应商）；
  客户端 4xx 不重试；`429` 时把上游 `Retry-After` 透传给客户端；
- 首字节超时 `first_byte_ms`、总超时 `timeout_ms`，由 `air.timer` 到点
  `shutdown(fd)` 唤醒。

### 6.2 控制面（MCP）

`POST /mcp` 与 `POST /admin/mcp`：`Content-Type: application/json`，
JSON-RPC 2.0 单请求（不做批处理）。支持方法：

- `initialize` → `protocolVersion`/`capabilities.tools`/`serverInfo`；
- `notifications/initialized`、`notifications/cancelled` → 204；
- `tools/list` → 工具数组（含 `inputSchema`）；
- `tools/call` → 执行；错误按 JSON-RPC `error`（协议层）与
  `result.isError`（业务层）分开；
- `ping` → `{}`。

认证：`Authorization: Bearer <JWT>` 或 `sk-air-*`；`/admin/mcp` 要求
`role=superadmin`（JWT）或 `scopes` 含 `admin` 的 key。工具见 [MCP.md](MCP.md)。

### 6.3 State 写入（CAS）

```
admin_mcp → air.mcp 校验参数 → air.admin：
   State *next = state_mutable();          // 深拷贝当前快照（新 Arena）
   ... 改 next ...
   state_commit(next):
       doc = state_encode(next)
       store.save(doc, /*base_version=*/next->version, &newver)  // CAS
       成功 → 原子安装 next（旧快照 refs--），失败 → state_free(next) 并返回 CONFLICT
```

冲突只可能来自并发管理操作（极少），上层重试一次即可；读路径永不加锁。

## 7. 鉴权设计

### 7.1 口令

- 创建用户：`alt = hex(16 字节安全随机)`（`air_rand_bytes`），
  `pwd_md5 = md5_hex(alt || password)`；
- 登录（`POST /auth/login`）：查 email → `enabled` → 算 `md5(alt||pwd)` →
  `str_eq_ct` 比对 → 签发 JWT；
- 口令策略：长度 8..128 字节、非空、不许等于 email；错误信息统一
  `invalid credentials`（不区分用户不存在/口令错）；
- 登录限速：按 email + 节点内存桶（默认 10 次/分钟），失败计数 5 次后
  退避 30s（内存态，集群各节点独立，够用且不引入共享依赖）。

### 7.2 JWT

- 算法 HS256（`jwt_secret_b64` 32 字节），`typ=JWT`；
- claims：`sub`(email)、`uid`、`role`、`iss`(state.auth.jwt_issuer)、
  `iat`、`exp`（`jwt_ttl_s`，默认 24h）、`jti`（随机 16 hex）；
- 校验：`std.data.jwt` 验签（内部常数时间比较）+ `exp`（允许 60s 时钟偏移）
  + `iss` + 用户仍存在且 `enabled` + `role` 以 State 为准（令牌里的 role
  只用于快速判定，最终以 State 记录为准）；
- 每 worker 令牌缓存：`fnv1a(token) % 4096` 直接映射，存
  `{token_hash, email, role, uid, exp_ms}`；State 版本变化时清空；
  缓存条目只存副本，不引用 State 内存。

### 7.3 API Key

- 形态 `sk-air-<32 hex>`；库中存 `prefix`（前 8 hex）与整串 `sha256`；
- 校验：`prefix` 查 `strmap` → `sha256(key)` → `str_eq_ct` → `enabled`
  → `expires_ms` → 用户 `enabled`；
- 明文只在创建时返回一次（MCP 结果里 `secret` 字段），之后不可再取。

### 7.4 授权矩阵

| 端点 / 工具 | anon | user | admin | superadmin |
|---|---|---|---|---|
| `/healthz` `/readyz` `/version` `/metrics` | ✓ | ✓ | ✓ | ✓ |
| `/auth/login` | ✓ | ✓ | ✓ | ✓ |
| `/v1/chat/completions` `/v1/responses` `/v1/models` | ✗ | ✓ | ✓ | ✓ |
| `/mcp` 自助工具 | ✗ | ✓ | ✓ | ✓ |
| `/admin/mcp` 只读工具 | ✗ | ✗ | ✓ | ✓ |
| `/admin/mcp` 写工具（用户/密钥） | ✗ | ✗ | ✓ | ✓ |
| `/admin/mcp` 写工具（供应商/模型/绑定/限额） | ✗ | ✗ | ✗ | ✓ |

## 8. 路由与故障转移

- 候选 = 模型 `bindings` 中 provider 存在、`enabled`、健康非 OPEN、
  成本未超 `cost_cap_micro` 的条目；
- 排序：`priority` 降序（小数字先？**约定：priority 大者优先**，同 priority
  为一档）；档内按 `weight` 加权随机；
- 重试：最多 `limits.max_attempts`（默认 3）次，依次换**未试过**的候选，
  优先同档，再降档；
- 权重随机用确定性哈希：`h = fnv1a(seed ^ model_idx ^ attempt)`，
  `r = h % total_weight`，避免每请求调 RNG（也便于测试复现）；
- `seed` = 请求 id 与用户 email 哈希混合（同一用户的连续请求尽量落在同一
  供应商，命中上游缓存；故障时自然切换）；
- 熔断：每 provider 连续失败 3 次 → OPEN 5s；OPEN 期间不选；到期变
  HALF-OPEN，放 1 个探针，成功 CLOSE、失败再 OPEN 10s（指数退避上限 60s）；
- 成本上限：本节点内存累计 `cost_used_micro` + 持久化基线（启动时从
  usage 快照载入）；达到 `cost_cap_micro` 即剔除，全部超限返回 503
  `provider_cost_capped`。

## 9. 性能设计（真实 RTT 门禁 ≥ 直连 95%）

### 9.1 门禁口径（必须写进 BENCH.md）

- 同机、同一份 `bench/fake_upstream.c6`、native release、`hey -z 3s` 3 轮取
  中位数、全部响应 200；基准前用 `admin.limits.set` 调高
  `per_user_rps` / `global_rps` / `per_user_inflight`（默认 20 rps 会回 429）。
- **真实 RTT 门禁（gate）**：`fake_upstream --latency-ms L --workers 4
  --reuseport` 作直连靶子（默认阻塞延迟，延迟主导上游），`airouter --workers
  4` 代理转发同一靶子；`c = 64 / 128 / 256`，`L = 5 ms / 10 ms`；断言
  `rps_proxy / rps_direct >= 0.95`。实测 6 组 ratio **0.9986–1.0064**（全部
  PASS），L=5ms 约 771–777 rps、L=10ms 约 386–393 rps，代理 threads=7、
  RSS 11–30 MiB（随并发连接数增长）。
- **loopback CPU 参考（informational，不作门禁）**：直连 `fake_upstream
  --workers N` vs 代理 `airouter --workers N`（N=1 与 4 对齐），c=8/32/64/
  128/256。实测 1v1 代理 2.9k–7.7k rps（直连的 3.7%–9.2%），4v4 代理
  22.7k–29.5k rps（直连的 11.4%–23.0%）；1 worker 约吃满 1 核、4 worker
  约 4 核（`threads = workers + 3`，不随 c 增长）。ratio 远低于 0.95 是
  CPU-bound 的必然结果，只用于量化热路径开销。
- **高并发上限调查（`--latency-async` 可选实验，16v16）**：L=10ms 时
  c=64/128/256 ratio 0.97；L=5ms 时 c=64/128 为 0.96–0.97，但 c=256 掉到
  0.89。16 worker loopback 全速约 68k rps（约 213 µs CPU/请求），5ms/256
  需要约 48k rps；SO_REUSEPORT 长连接哈希偏斜使部分 worker 超过约 23 条
  连接而先撞每 worker CPU 上限（每 worker 容量约 4.3k rps），并非 RTT 开销、
  `max_conns`、`up_mu` 或 DNS 串行化。详细 A/B 与 profile 见 `docs/BENCH.md` §3。

### 9.2 每请求开销预算（loopback、小请求）

| 阶段 | 目标 | 手段 |
|---|---|---|
| accept | 1 syscall / 连接 | 每 worker 独立 epoll + 一次 accept 循环取空 backlog |
| 读请求 | 1..2 read + 1 epoll | 连接缓冲初始 2 KiB，按 2048→4096→8192→16384 翻倍；头体同读；await-first |
| 解析 | 无 malloc | 自研指针扫描 `hc_scan_head` / `hc_line`（不依赖 std.net.http） |
| 鉴权 | 常数时间比较 | API key 只存 SHA-256 摘要、JWT HMAC；chat profile 中 SHA-256 约 4.5% |
| 选路 | 无每请求分配 | 绑定表 + priority/weight 确定性哈希 + provider 健康/熔断 |
| 上游写 | 池化连接 | 每 worker 线程独立 keep-alive 池（`pthread_self` 认领槽，空闲上限 32）；`TCP_NODELAY`；请求头/体一次写 |
| 上游读 | 1..N read | 收缓冲初始 2 KiB、上限 16 KiB；chunked 增量帧；等待用宏内联 `await c6_io` |
| 客户端写 | 零多余子任务 | 固定小响应/头部在 HTTP 宏内联写循环（EAGAIN/部分写才挂起），响应头手写拼装替代 `snprintf` |
| 调度 | 热路径零子任务 | `await f()` 每次建任务块；等待/读/写/延迟改宏内联 `await c6_io`（profile 基线 co2_* 曾占 45–55%） |
| 计量 | 原子加 | 按 provider 下标数组；每 worker 池/DNS 缓存避免跨线程锁 |

### 9.3 关键取舍

- **连接缓冲不缩容**：初始 2 KiB，请求头/响应头超过时翻倍到 16 KiB（每连接
  最多 3 次 realloc）；keep-alive 连接保留已增长缓冲，按 2 KiB 档算每连接约
  8 KiB（含结构体），内存 ≈ 连接数 × 档位；
- **不做请求体流式转发**：缓冲完整请求体换来一次上游写与简单错误处理，
  `limits.max_request_bytes` 默认 16 MiB，超限 413；
- **不用 `std.net.httpd`**：它每请求 `Connection: close`，keep-alive 是吞吐
  的前提；
- **不做逐请求日志**；`/metrics` 暴露计数，需要排障时开 `debug` 日志
  （会掉性能，文档写明）；
- **多 worker 线程、每线程独立运行时**：新 `rt.c6` 是 per-thread runtime，
  每个 worker 线程跑自己的调度器/epoll/上游池/DNS 缓存，共享不可变 State
  快照；`SO_REUSEPORT` 让内核在 socket 层分流，无 accept 惊群；worker 上限 16，
  跨机扩展直接加节点（§11）。
- **loopback 开销构成**：C99 符号化 profile 显示基线时间主要在 (a) 协程
  调度/子任务块 `co2_block/find/new/call/leaf/runlink`（45–55%）、(b) 头部/
  JSON 处理（`vfmt`、`hc_scan_head`/`hc_line`、`memcmp`，15–20%）、
  (c) 上游 socket/epoll（较小）、(d) 鉴权 SHA-256（chat 约 4.5%）；M10c
  优化把热路径 `await f()` 与响应头 `snprintf` 砍掉后 chat 1v1 +45%、16
  worker loopback +107%。

## 10. MCP 控制面（查询式，工具面恒定）

操作表与入参见 [MCP.md](MCP.md)。**设计要点：工具不随 API 膨胀**。

`tools/list` 永远只返回 4 个元工具：

| 元工具 | 作用 | 出参体积 |
|---|---|---|
| `api.version` | 版本 / 操作总数 / 可见操作数 | <200 B |
| `api.list` | 分页列操作目录（op + 一句话 + 是否变更 + scope，**不含 schema**） | 每行 <200 B |
| `api.describe` | 查**单个**操作的完整 `input_schema`/`output_schema`/示例 | ~0.5–1 KB |
| `api.call` | 执行一个操作：`{op, args}` | 结果本身 |

所有管理能力是 `air.mcp` 里的一张**静态操作表**（op、scope、mutating、
summary、input_schema JSON、处理函数指针）。新增 API = 表里加一行 + 一个
处理函数 + 一个 test；`tools/list` 不变，老 agent 不需要重新拉工具定义。
渐进披露链路：`api.list` → `api.describe(op)` → `api.call(op, args)`。

设计约束：

- 所有写操作走 `air.admin`（唯一改 State 的路径），MCP 只做协议、权限与
  参数校验（按 `input_schema` 严格校验：类型/枚举/范围/未知字段拒绝）；
- 可见性按身份过滤：用户面只看得到 `user.*`；admin 看不到 superadmin 的写
  操作（`api.describe` 对不可见 op 回 `NOTFOUND`，不泄漏存在性）；
- 每个写操作记一条审计（含失败尝试），环形上限 4096，随 State 持久化；
- `arguments` 在 `Arena` 上解析，成功/失败都不泄漏；
- 返回 JSON 用 `Buf` 拼装，`Content-Length` 明确，`application/json`；
- 失败语义：协议错误（未知方法、坏 JSON-RPC）= JSON-RPC `error`；
  业务错误 = `result.isError=true` + `content[{type:"text",text:"<code>: <msg>"}]`。

## 11. 集群设计（大规模部署）

### 11.1 无状态节点

节点本地只有：监听配置（env/args）、State 快照、上游连接池、内存计数。
任何请求可以在任何节点完成；JWT 用同一份 `jwt_secret` 本地验签，不需要
会话粘滞（上游 keep-alive 池是每节点的，粘滞只影响命中率，不影响正确性）。

### 11.2 共享 Store

| 模式 | 适用 | 一致性 | 说明 |
|---|---|---|---|
| `file` | 单机、共享盘（NFS/RWX） | 强（flock + CAS） | 默认；K8s 单 pod 或共享 PVC |
| `redis` | 大规模多节点 | 强（`SET NX PX` 粗锁 + 版本比对） | 推荐生产 |

State 轮询：每 `state_poll_ms`（默认 2000）读 `version`（Redis 只读一个
`GET`，文件模式 `stat` 比 mtime）+ 变化才拉全文；拉取失败保留旧快照并计数
`state_reload_errors`（不摘流量，保持可用）。

### 11.3 心跳与节点视图

- 每节点每 5s 写 `<files>/nodes/<node_id>.json`（或 Redis `air:node:<id>`，
  TTL 15s）：`{node_id, role, addr, started_ms, inflight, rps, state_version,
  age_ms}`；`age_ms` 在内存视图恒 0，读取方按文件 mtime/TTL 判 `stale`；
- 心跳用临时文件 + `rename` 原子覆盖，读方不会读到半截 JSON；`node_id`
  只收 `[A-Za-z0-9._-]` 且不以 `.` 开头才写，否则跳过并告警；退出时删文件；
- `admin.cluster.nodes` 合并心跳列表；超时节点显示 `stale`；
- 无 leader：唯一需要「先到先得」的是 State 引导，用文件 `O_EXCL` /
  Redis `SET NX` 抢；抢输的节点等 500ms 重新 load。

### 11.4 限流与配额的近似语义

- `per_user_rps`（默认 20）、`per_user_inflight`（默认 64）、`global_rps`
  （默认 0=不限）是**每节点进程内存桶**：多 worker 线程共享同一把锁/计数，
  集群实际上限 ≈ 节点数 × 配置值（文档明确写出）；进程重启清零；
- 窗口是**按墙钟毫秒的 1 s 固定窗口**（`now_ms - win_ms >= 1000` 即清零），
  不保留上一窗口计数，跨窗口边界可能出现最高约 2× 的瞬时突发；用户键 =
  email 的 FNV-1a 映射到 256 个槽（线性探测），槽满/找不到空闲槽时该用户
  级检查跳过（仍受 `global_rps` 约束），因此它是近似限流而非精确配额；
- 基准前必须用 `admin.limits.set` 调高限流（例如 `per_user_rps=100000,
  global_rps=1000000, per_user_inflight=4096`），否则 chat 压测会得到 429；
- 月度成本配额：每节点内存累计 + 启动基线；用量快照每
  `usage_flush_ms`（默认 10s）落盘到 `usage/<node>.json`；超限判定基于
  本节点视图 + 最近基线，最坏超额 ≈ 10s 流量 × 节点数；
- 需要严格全局限额时：`store=redis` 下可把该用户切到 `strict` 标记，
  `INCRBY` 计数（本期留接口，见 §13）。

### 11.5 滚动升级与排空

1. `SIGTERM`/`SIGINT` → 信号处理器只做 async-signal-safe 的事：原子置
   `draining` + 往启动期建好的 socketpair 写 1 字节，唤醒主事件循环里的
   watcher 协程；`/readyz` 立刻 503（`reason=draining`），新的数据面请求
   直接回 503 `draining`；
2. 排空期间监听保持打开（让 LB 探测仍能拿到 `/readyz` 503 而非连接拒绝），
   在飞请求继续跑完（上限 `grace_ms`，默认 30000，`AIR_GRACE_MS` 覆盖）；
3. 在飞清零或 `grace_ms` 到期 → 后台收尾线程 join 心跳线程、删除心跳文件、
   记一行 `draining: 退出`，随后 `exit(0)`（内核关闭所有 fd；超时未完成的
   在飞请求由客户端看到连接关闭）；
4. usage 快照落盘（`openai_flush_usage`）与上游池显式关闭尚未接线，见
   REMAINING；心跳注销已在此路径完成。

### 11.6 指标（Prometheus 文本）

`airouter_requests_total{model,provider,status}`、`airouter_tokens_total{dir}`、
`airouter_upstream_errors_total{class}`、`airouter_inflight`、
`airouter_state_version`、`airouter_state_reload_total`、
`airouter_upstream_pool{state}`、`airouter_ready`、进程 RSS/CPU（`/proc`）。

## 12. 构建与部署

### 12.1 两条构建路径（硬要求）

```sh
# debug：c6c 的 x86 native 后端，带调试信息，静态 ELF
#   c6c build 按 import DAG 做模块级并行编译 + 内容寻址缓存（-j 1..16）
make debug      # JOBS=$(nproc)（钳到 16）→ c6c build -j $JOBS
                #   c6c.yaml: dev_flags [-g -O1], parallel: 16

# release（默认交付/门禁）：c6c 的 native x86 后端 + release_flags(-O2) → 静态 ELF
#   c6c build --release 按 import DAG 做模块级并行编译，产物约 5.36 MB
make release    # JOBS=$(nproc) 钳到 16 → c6c build --release -j $JOBS
                #   产物 build/airouter-release

# release-c99（备用/对照）：同一对工具链（0.7.x + v2）的 C99 后端 + gcc 优化 + 静态链接
#   三阶段并行：逐 TU --emit-c（xargs -P）→ 逐 TU gcc -c（xargs -P）→ 一次链接
make release-c99  # JOBS 同左 → scripts/build_c99.sh -j $JOBS
                  #   产物 build/airouter-release（约 454 s，约 5.51 MB）
```

判据（`make link-audit`）：两个产物都 `statically linked`；`readelf -dW` 无
`NEEDED`；`readelf -lW` 无 `INTERP`。

并行度约定：

- `JOBS ?= $(shell nproc)`，c6c 的 `-j` 上限 16，脚本自行钳位；
- `make test` 逐模块并行（`xargs -P $JOBS`），失败按模块名汇总；
- 顶层 **不要** `make -j` 同时跑多个构建目标（c6c 的工程锁会串行化，
  收益为零）；并行度用 `JOBS=N make debug/release/test` 表达；
- 增量：debug 路径命中 `build/.c6cache`，release 路径按 TU 的 `.o` mtime
  跳过未变源文件（脚本先比 `.c` 与 `.c6` 时间戳）。

### 12.2 运行

```sh
./airouter --listen 0.0.0.0:8787 --workers 8 \
           --store redis --redis 127.0.0.1:6379 \
           --node-id node-1 --admin-email admin@example.com
# 首次启动打印一次性超管随机口令（或 --admin-password 指定）
```

K8s：Deployment（3+ 副本，`/readyz` 探针）、Service、Ingress 终止 TLS
（HTTP/1.1 → 8787）、共享 Redis；`terminationGracePeriodSeconds` ≥ 45。

## 13. 安全边界与已知限制（诚实清单）

1. **入站 TLS 不在进程内**：C6 std 没有 TLS 服务端（无 RSA/ECDSA 签名），
   由 Ingress/LB 终止；私网内 8787 明文。若要求进程内 HTTPS，需要补
   Ed25519/ECDSA 签名实现（后续里程碑，不在本期）。
2. **上游证书签名不验证**：std 没有 RSA/ECDSA 验签。默认做链结构校验；
   生产建议给每个 provider 配 `pin_sha256`（叶证书 DER 的 SHA-256），
   等价于 HPKP 级别的绑定；未配 pin 时存在中间人风险，**必须**在部署
   文档中明示。
3. **只支持 TLS 1.3 + ChaCha20-Poly1305**：供应商若不支持该套件会连不上
   （主流云厂商均支持）；日志会给出明确 `TLS_SUITE` 错误。
4. **MD5 口令摘要不是现代口令哈希**：按需求实现 `md5(alt+pwd)`，盐与
   常数时间比较可挡彩虹表与计时侧信道，但抗暴力破解弱；文档建议
   `--admin-password` 用 16+ 随机字符，并给后续迁移预留 `pwd_scheme` 字段。
5. **限流是每节点近似**（§11.4），严格全局限额未实现。
6. **不支持 HTTP/2 入站**；上游也只走 HTTP/1.1。
7. **单进程内 State 快照全量复制**：用户/模型规模上限由 State Arena
   大小决定（默认 16 MiB，约 2 万用户/2 千模型），重载是 O(文档大小)。
8. **并发规模受三样东西同时约束**，启动期会把实际值打进日志
   （`conn budget: max_conns=N nofile=cur/hard timer_slots=M`）：
   - **fd 软限**：默认 1024 只能撑 ~500 连接；`--max-conns 60000` 会把目标
     fd 折算成 `2*max_conns+256` 并在启动期 `setrlimit` 抬软限（受硬限约束，
     抬不到只 WARN 不退出）。容器/ systemd 必须配 `LimitNOFILE`，否则会被
     hard limit 卡住。
   - **定时器槽**：`tmr_init_cap(min(max_conns, fd预算/2))`。表满时 `tmr_arm`
     返回 0（**拒绝**新连接），不再静默丢弃 deadline —— 后者会导致请求永不
     超时，属于正确性 bug，不是容量取舍。
   - **每连接常驻内存**：读写缓冲默认 **2 KiB**（`air.http` 入站、`air.up`
     收/发各一份），请求头/响应头超过 2 KiB 时按 2048→4096→8192→16384
     翻倍增长（上限 16384，超了 431），一次连接最多 3 次 realloc，热路径
     仍然零分配。按 2 KiB 档算，每连接约 8 KiB（含结构体），10 万连接
     ≈ 800 MB；10 万连接的另一个前提是 `--nofile ≥ 200256`。
9. **运行时并发模型取决于工具链版本配对**：当前 c6c 0.7.0 + `c6c/lib/rt.c6`
   v2（227126 字节）是 **per-thread runtime**：每个 worker 线程有自己的
   调度器/epoll 状态（协程不占 OS 线程，网关线程数 = `workers + 3`，上限
   16 worker；1v1 loopback direct c=64 81.9k / c=256 79.3k）；PATH 里的
   c6c 0.6.7 + `~/.local/lib/c6/rt.c6` v1 是每协程一条 OS 线程（64 连接 69
   线程，c=256 1k）。工程已在 `Makefile` 成对钉死 `C6C` 与 `C6C_RT`
   （`make toolchain` 错配即失败），切换编译器/`rt.c6` 时模块缓存按内容哈希
   自动失效重编。C99 后端的 async 帧缺口已由 c6c 提交 `7099dcb` 补齐，
   所以 `make release-c99` 与 `make release` 用**同一对工具链**；默认交付
   与性能门禁仍走 native（Web 控制台合入后约 5,724,896 字节、缓存热构建约
   0.5 s），C99 路径（约 454 s、5,512,664 字节，为 Web 控制台合入前基线）作
   备用/对照。两种产物都是静态 ELF；`tests/e2e.py` 共 21 项用例（含 Web 控制台
   `web-ui` 与 `web-ui-browser`）。
10. **性能口径与高并发 CPU 上限**：真实 RTT 门禁的精确判据是
    `proxy_rps / direct_rps >= 0.95`（4v4 假上游默认阻塞延迟、c=64/128/256、
    L=5/10 ms、全部 200；实测 ratio 0.9986–1.0064，PASS）。loopback CPU
    参考远低于 0.95（1v1 3.7–9.2%，4v4 11.4–23.0%），因为直连靶子只回预生成
    常量，代理 CPU 先饱和；这只作开销参考，不是回退指标。高并发真实 RTT
    极限下（`--latency-async` 16v16、L=5ms、c=256、直连约 48k rps）代理
    ratio 降到约 0.89：瓶颈是每 worker CPU 与 `SO_REUSEPORT` 长连接分布
    偏斜，不是 RTT、`max_conns`、`up_mu` 或 DNS；该场景需要更高单核效率、
    更多节点或更高 worker 上限（当前硬上限 16）。默认阻塞延迟门禁验证的是
    上游延迟主导时的开销可忽略；完整表格与调查见 `docs/BENCH.md` §3。
11. **Web 控制台无前端构建链**：前端是手写原生 JS + 内嵌 Bootstrap 5.3.3，
    改 `web/` 后必须运行 `make web-assets` 重新生成 `src/air/web_asset_*.c6`
    与 `src/air/web_assets.c6`（生成物提交，禁止手改）；后端 7 个 `A_NONE`
    操作仍返回 `UNSUP`，UI 中显示 `UNSUP`/未实现提示，不伪造数据。控制台不
    新增管理 REST 端点，权限/审计/错误语义与 MCP 一致（见 [WEB.md](WEB.md)）。

## 14. 里程碑

见 [TODO.md](../TODO.md)。验收命令一律以 `make` 目标为准。
