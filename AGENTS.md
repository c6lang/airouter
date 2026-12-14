# AGENTS.md — airouter 编码规范（C6）

本文件是**所有**改动的前置约定。任何提交先过 §0，再过 §7 的四道门禁。

airouter 是一个 C6 写的 OpenAI 兼容推理网关：数据面转发 `/v1/chat/completions`
与 `/v1/responses`（含 SSE 流式透传），控制面只有 MCP（普通用户面 + 超管面；
内置 Web 控制台只是 MCP 与数据面的浏览器客户端，见 `docs/WEB.md`），
模型与供应商多对多，多用户、JWT、静态二进制、可水平扩展。

---

## 0. 第一条铁律：先问「C6 已经有什么」

> 禁止把 C6 当 C 用；禁止在 `std/` 已有实现时自己再造一遍；
> 禁止为了「看起来像高性能 C」引入内联汇编或裸 syscall。

C6 的强项是**语言级**的：错误传播、清理、容器、协程、模块、接口、插值、
泛型。把这些用满，代码自然比 C 短且安全；反过来，手写状态机、手写哈希表、
`goto cleanup`、`int rc` 逐层传，都属于**返工**。

### 0.1 必须优先复用的语言特性

| 需求 | 用 C6 的 | 不要写成 |
|---|---|---|
| 字符串 | `Str` 视图 + `S("lit")` + `char[:]` | 裸 `char *` + `strlen` |
| 可变长字节 | `Buf`（本项目 `air.util`，`realloc` 封装） | 手写 `char buf[4096]` + 截断 |
| 失败传播 | `T!error` + `try` / `catch` | `int rc` 逐层手传 |
| 带消息错误 | `return err (ID, "msg")` + 模块 `enum Error` | 返回 `-1` 再查全局 |
| 清理 | `defer` / `errdefer` / `iserr()` | 每个出口手写 free/close |
| 遍历 | `foreach (x = it)` / `foreach (s = str->split(','))` | 下标 for 硬扫 |
| 拼文本 | `f"..{expr}.."`（仅非热路径） | `snprintf` 拼缓冲 |
| 多态 | `interface`（结构化，无需 impl） | 函数指针表 + 手写 vtable |
| 带类型容器 | 状态构建用 `Arena`；**热路径禁用托管容器** | 手写链表/哈希 |
| 并发/IO | `async` / `await c6_io` / `co` / `task` | 手写 poll 状态机、阻塞 IO |
| 真并行 | `spawn f()`（仅启动期/后台线程） | 每请求起线程 |
| 测试 | `test "..." { }` | 另建测试框架 |
| JSON | `std.data.json`（控制面/配置） | 手写 JSON 解析器 |
| HTTP 报文 | `std.net.http`（零分配解析） | 正则/`sscanf` 解析 |
| 摘要/编码 | `std.encoding.{md5,sha256,base64,random}` | 自写 MD5/SHA |
| JWT 验签 | `std.data.jwt`（HS256/384/512） | 自写 JWS |
| 时间/文件 | `std.os.time` / `std.os.fs` | `time()` + `open` 裸调 |

### 0.2 本项目的额外硬约束（比语言规范更严）

1. **热路径不许分配**：`/v1/*` 每请求只允许：
   - 连接自带的 `in` / `body` 缓冲（按需增长、连接复用，不 free）；
   - 上游连接自带的 TLS 明文缓冲。
   禁止 `malloc` / `new` / `Vect` / `Map` 出现在 `app_serve_conn` → handler →
   `up_*` 的同步段里。确需一块临时内存（如重组 model 名），用 `alloca`
   语义的栈缓冲 + 上限（`AIR_TMP_MAX 4096`），超出直接 413/500。
2. **请求路径不许阻塞**：只许 `await c6_io` 与 `await` 子任务；不许
   `read/write`（阻塞语义）、`usleep`、`pthread_*`、`getaddrinfo`。
3. **不许 `spawn` 每请求**：线程只在启动期（workers）、后台（reaper、
   state poller、usage flush）出现。
4. **不许内联汇编 / 裸 syscall**：release 必须能过 C99 后端（`--emit-c`），
   汇编与 `__asm__` 会让 release 构建直接失败。
5. **托管引用（`@T`）/ `new` 不进请求路径**；`Vect@T` / `Map@(K,V)` 只允许
   在配置/状态构建、测试、后台线程里用。
6. **不许全局可变状态**在模块间传值。唯一允许的全局是：
   - `state` 持有者（带引用计数，见 `air.state`）；
   - 原子计数器（`std.core.atomic`）；
   - `cfg`（启动后只读）。
7. **不许把错误码写成裸数字**：每个模块声明自己的 `enum Error`，槽号在
   `errbase.def` 里钉死（`0x6100+`），新增模块先领号。
8. **鉴权比较必须常数时间**：口令摘要、JWT 签名、API key 摘要一律
   `str_eq_ct`/`md5_eq`/`sha256_eq`，禁止 `strcmp`。
9. **日志不许打密钥**：`Authorization`、`api_key`、`jwt_secret`、口令摘要
   一律脱敏；热路径默认不打日志（只计数）。
10. **不许把 `true/false` 当布尔**：C6 用 `int`，1/0；JSON 读出用
    `get_bool`，写出用 `true`/`false` 字面量。
11. **不许用 `Str` 当工程里的类型名**：C6 的 `import` 是**文本包含、声明向后
    泄漏**，而 `std/text/str.c6` 里有 `struct Str`。一旦你的 TU 同时见到它和
    工程的 `typedef char[:] Str`，std 那边的 `self->s` 会被判成「`char[:]` 没有
    成员 s」，整条 import 链编不过。工程的切片别名一律叫 **`StrS`**
    （`S("...")` 宏不变）。已因此踩过三次：`std/net/tlsrec`、`std/net/quictls`、
    `std/data/json`。同理，新增的工程类型别名都加项目前缀（`AirXxx` / `XxxS`），
    不要占用标准库可能用到的短名字。

### 0.3 每个新模块的自查（缺一条不算完成）

- [ ] `module air.xxx;` 在 `src/air/xxx.c6`（模块名 = 路径）；
- [ ] 对外接口用 `Str` / 切片 / 结构体，不用裸指针当字符串；
- [ ] 可失败路径是 `T!error`，调用方 `try` 或 `catch`；
- [ ] 资源清理是 `defer` / `errdefer`；
- [ ] 至少一处 `foreach`、一处 `f".."`（有文本输出时）；
- [ ] 至少 3 个 `test "..." { }` 块，且 `make test` 通过；
- [ ] 先查过 `std/`：没有重复实现已有模块；
- [ ] 需要多态/容器时，先考虑 `interface` / `Arena` 而不是手写；
- [ ] 模块头注释写清「不做什么」（边界比功能更重要）。

---

## 1. 代码硬指标

| 规范 | 指标 | 怎么量 |
|---|---|---|
| 文件长度 | ≤ 1200 行 | `wc -l <file>` |
| 函数长度 | ≤ 80 行 | `scripts/lint.py` |
| 行宽 | ≤ 88 字符（Unicode 码点） | `scripts/lint.py` |
| 缩进 | 4 空格，无制表符 | `scripts/lint.py` |
| 嵌套深度 | ≤ 5 层 | 人工评审 |

- 一文件一模块，模块名就是路径：`module air.http;` 在 `src/air/http.c6`；
- 符号带模块前缀（`http_*`、`state_*`、`up_*`、`mcp_*`），跨模块调用永远
  写全名，避免弱别名歧义；
- `async` 函数**不能是方法**（编译器限制），异步接口统一
  `async int xxx(void *h, ...)`，句柄结构体放 `struct Xxx`，同步部分用方法；
- 结构体方法：第一个参数是该结构体指针的文件作用域函数；
- 只在避免环形 import 时用 `void *` 句柄；能用具体类型就用具体类型；
- 宏不进 `f".."`，也不跨 `import` 传递；
- 注释写「为什么」和「边界」，不写「这行在赋值」。

## 2. 模块边界（谁拥有什么）

| 模块 | 拥有 | 明确不做 |
|---|---|---|
| `air.base` | 角色、身份、时钟、常量、状态码 | 不含业务逻辑 |
| `air.util` | `Buf`/`strmap`/字符串/JSON 快扫/日志 | 不含网络与业务 |
| `air.cfg` | 启动配置（env/args） | 不读 State |
| `air.store` | `interface Store` + 文件后端 | 不做 Redis 细节 |
| `air.store_redis` | Redis RESP 客户端 + Redis 后端 | 不碰业务 |
| `air.state` | State 类型、编解码、持有者、引用计数、校验 | 不做 HTTP/MCP |
| `air.auth` | md5(alt+pwd)、JWT 签发/验签、API key、RBAC、令牌缓存 | 不写 store |
| `air.reg` | 模型解析、绑定、健康熔断、加权选择、故障转移 | 不发网络请求 |
| `air.http` | 连接状态机、报文解析、响应写出、SSE 透传原语 | 不做路由/鉴权 |
| `air.up` | 上游连接池、异步 TLS 1.3、请求编码、响应头解析 | 不做业务映射 |
| `air.openai` | `/v1/*` 兼容层、转发泵、错误映射、计量 | 不碰 MCP |
| `air.admin` | 用户/密钥/供应商/模型/绑定的变更 + 审计 | 不做 JSON-RPC |
| `air.mcp` | MCP 协议、JSON-RPC、工具表、参数校验 | 不直接改 State（走 admin） |
| `air.cluster` | 监听、worker 线程、state 轮询、心跳、指标、排空 | 不做业务 |
| `air.web` | Web 控制台静态资源路由（`/`、`/ui/*`）与启动期解压 | 不做业务/管理 REST |
| `air.web_assets` | 生成的内嵌资源表与解压加载器（生成物，勿手改） | 不含业务逻辑 |
| `air.app` | 组装根：连接循环 + 路由 switch + 优雅退出 | 不含业务分支 |
| `main.c6` | `main()`：解析配置 → `app_run` | 不含逻辑 |

Web 控制台：前端源文件在 `web/`（`index.html`、`css/`、`js/`、`vendor/`，
Bootstrap 5.3.3 内嵌，无 CDN）；`scripts/gen_web_assets.py` 从 `web/` 生成
`src/air/web_assets.c6` 与 `src/air/web_asset_{boot,core,views1,views2,views3}.c6`。
**这些生成物禁止手改**，改 `web/` 后运行 `make web-assets`（`make test` 用
`make web-assets-check` 校验一致）。`web/` 前端文件不受 C6 lint 的行数/函数
限制，但必须保持无内联脚本与内联事件处理器（`index.html` 的 CSP 为
`script-src 'self'`）。

## 3. 异步与线程规则

- 每个 worker 是一个 `spawn` 出来的 OS 线程，线程内跑自己的
  `__c6_co_run()` 事件循环；监听用 `SO_REUSEPORT`，每 worker 一个监听 fd；
- 协程里**不许**持有跨线程锁后 `await`（会卡住整个线程的事件循环）；
  需要跨线程共享的只有原子计数、State 引用计数、reaper 的 deadline 数组；
- `await` 前把要跨挂起点的中间值放进局部变量（编译器只保证帧槽，不保证寄存器）；
- 子任务用 `task t = f(...); await ...; if (__c6_co_wait(t) != 0) ...`，
  或者 `co f(...)` 交给顶层；**没有句柄的 `co` 任务不许在别处引用**；
- 超时由 `air.cluster` 的 reaper 线程负责：到点 `shutdown(fd, SHUT_RDWR)`
  唤醒挂起的协程；协程醒来后按 `-1/0` 走清理路径，**不许**依赖定时信号；
- 排空：`SIGTERM` 只置原子标志 + `shutdown(listen_fd)`，各 worker 处理完
  在飞请求后退出；`/readyz` 立刻转 503。

## 4. 错误与错误码

- 模块内：`enum Error { OK = 0, INVAL = 1, NOMEM = 2, ... };`
- 返回 `T!error`，调用方 `try`（原样上抛）或 `catch e { ... }`（就地处理）；
- 错误码号段由 `errbase.def` 钉死：`air.base` `0x6100` … 新增模块先加行；
- 对外错误映射集中在 `air.openai`（OpenAI 形状）与 `air.mcp`（JSON-RPC
  error），**不要在底层抛 HTTP**。

## 5. 内存与所有权

- 每个连接一块 `air.http.HttpConn`，`in`/`body` 缓冲挂在连接上，跟连接
  同生共死（`defer` 在 `app_serve_conn` 里）；
- State 是**不可变快照**：读者 `state_acquire()` / `state_release()`，
  写者克隆 → 改 → `state_commit()`（Store CAS）→ 安装新快照；
- 旧快照延迟回收（引用计数归零才 free），读者绝不见到半更新的 State；
- `Arena` 用于「一次构建、整体丢弃」（State 解析、MCP 参数解析），
  `reset` 即释放，不 `malloc` 单个字段；
- 所有 `malloc` 必须能在同函数（或同连接）的 `defer` 里找到对应 `free`。

## 6. 测试

- 每个模块 ≥3 个 `test "..." { }` 块：正常路径、错误路径、边界；
- 单模块跑：`c6c -I src -I $(C6_ROOT) -test src/air/<mod>.c6`；
- 全量跑：`make test`（逐模块）；
- 端到端：`tests/e2e.py`（真起进程 + 假上游 + curl），`make e2e`；
- 性能：`bench/run_bench.sh` / `make bench`（真实 RTT 口径 ratio = 代理/直连
  ≥95%；loopback CPU 只作参考，见 `docs/BENCH.md`）；
- 修 bug 先加 test 块再修（回归钉死）。

### 6.1 `-test` 的 512 块截断（坑，必须知道）

c6c 0.6.7 的 test 注册表是**固定 512 项**，满了以后**静默丢弃**后面的 test
块，收尾仍打印 `512 test(s), 0 failure(s)`。注册顺序 = 编译顺序：**import
进来的模块在前，本模块自己的 test 在后**。所以一个 import 很多 std 模块的
文件（`mcp.c6`、`opreg.c6`、`app.c6`、`openai.c6` 等）会**吃满 512 全部来自
std，自己的 test 一个都没跑**，而门禁仍然绿。

判据（每次都要看，别只看 `0 failure`）：

| 现象 | 含义 |
|---|---|
| `N test(s)` 且 `N == 512` | **截断了**，本模块的 test 没跑，结论无效 |
| `-test-filter=<本模块独有词>` 输出 **0 字节** | 该 test 根本没注册（在 512 之外） |
| `-test-filter` 必须**写在 `-test` 之后** | 写在前面 c6c 会静默无输出 |

因此：本模块的 test 数必须独立核对——先 `grep -c '^test "' 文件` 得到期望
条数，再用 `-test-filter` 分组（每组都写在 `-test` 之后）跑到 `N` 与期望相符
且 `0 failure`。只看到 `512 test(s), 0 failure(s)` **不算通过**。

**换成 0.7.0 之后的行为（2026-12-14 实测）**：超过 512 项时 0.7.0 直接**编译
报错**，不再静默截断；因此 `N == 512` 本身不再等于「被截断」，但核对方法不变
——`N` 要等于「本 TU 里工程 `test` 块数 + 实际 import 的 std 测试数」，并且
`-test-filter` 能把本模块的每条描述都跑出来。实测：`$C6C test` 工程级
`193 test(s), 0 failure(s)` = 工程 157 条（19 模块）+ std 36 条；timer 单文件
`62 test(s)` = 18 个块 + std 44 条。

**测试块共享同一进程的全局表**：同一模块的 test 块按注册顺序共用静态存储
（`timer` 的 deadline 表就是这样被前一个块污染的，6 条失败只在项目级单进程
运行时出现）。所以每个会改全局状态的 test 块必须**自己复位**（例如
`tmr_test_reset()`），并在报告里说明「倒序重跑一遍仍全绿」。

### 6.2 工具链必须成对（编译器 0.7.0 + v2 运行时）

**结论**：本工程只认「`c6c 0.7.x`（源码树 `/home/winger/c6/c6c/build/c6c`）+
源码树 `c6c/lib/rt.c6`（v2 运行时）」这一对；PATH 里的 c6c 0.6.7 配的是
v1 运行时，**不许**用来构建或跑性能数字。Makefile 已把这对写死（`C6C` /
`C6C_RT` 并 `export`），`make toolchain` 错配即失败，且是 `debug` / `test` /
`release` 的前置。

两点必须同时记住：

1. **① 工具链成对钉死 `C6C` + `C6C_RT`**：编译器与运行时是**一对**，不能只
   换其中一个。错配在**链接期**才炸，而且只有真用到协程的 TU 才炸——桩程序
   照样链接成功：0.6.7 + v2 报 `未定义的符号 '__c6_co_publish'`（v2 只提供
   `__c6_co_new2`）；0.7.0 + v1 报 `未定义的符号 '__c6_co_arg2'`。所以必须由
   `make toolchain` 提前判，不能等链接；换机器/显式指定时两个变量一起传。
2. **② 新 `rt.c6` 是 per-thread runtime**：每个 worker 线程有自己的调度器/
   epoll 状态（协程仍不占 OS 线程），多 worker 各自跑自己的调度器；进程线程
   数 = `workers + 3`（worker 线程 + state poller/timer reaper/heartbeat 后台
   线程），上限 16 worker。运行时仍然必须与编译器成对，保持 `C6C` / `C6C_RT`
   一起 export/切换（模块缓存按编译器自身哈希与 `rt.c6` 内容哈希自动失效，
   换编译器或 `rt.c6` 无需手工清缓存）。

同一台机、同一份 `bench/fake_upstream.c6` 实测（数字见 `docs/BENCH.md` §4）：

| 口径 | 线程（空载 → 64 空闲连接） | c=8 rps | c=64 rps | c=256 rps |
|---|---|---|---|---|
| v1（c6c 0.6.7 + `~/.local/lib/c6/rt.c6`） | 5 → **69** | 63k | 20k | **1k** |
| v2（c6c 0.7.0 + `c6c/lib/rt.c6`，当前 per-thread） | 2 → **2** | 81.9k | 81.9k | **79.3k** |

原因：v1 的每个挂起协程是 `CLONE_THREAD` 一条 OS 线程 + futex 令牌 + `poll`，
线程数随连接数线性涨，c=256 吞吐塌方；v2 现在是每线程独立调度器 + epoll，
协程不占线程（单 worker 靶子 64 连接仍是 2 线程，c=256 还有 79.3k；网关多
worker 是 `workers + 3` 个线程，不随连接数涨）。

**release 默认 native 0.7.0 + `-O2`**：交付与性能门禁走 `make release`
（`c6c build --release`，仍静态 ELF，Web 控制台合入后产物 **5,724,896 字节**，
缓存热构建约 0.5 s）。C99 后端在 0.7.0 + v2 这一对下**已支持任务帧 async**，
`make release-c99`（同一套 `C6C` / `C6C_RT`，经 `scripts/build_c99.sh` 调
`gcc -O2 -static`）可作 native 之外的备用/对照路径（构建约 454 s、
产物 5,512,664 字节）。性能门禁仍一律在 `make release` 产物上测。
真实 RTT 门禁（4v4 默认阻塞延迟 5/10 ms、c=64/128/256、全部 200）实测 ratio
0.9986–1.0064（PASS，≥0.95）；loopback CPU 参考只有 3.7–23.0%（不作门禁）；
高并发 5ms/c=256 异步延迟对照 ratio 约 0.89（CPU/连接分布容量限制，见
`docs/BENCH.md` §3.3）。

为什么**不能**把 v2 全局装进 `~/.local/lib/c6/rt.c6`：PATH 里的 0.6.7 会立刻
全线链接失败（它只会发射 `__c6_co_publish`）；反过来把 0.7.0 放进 PATH 也可能
和机器上其它钉旧 ABI 的工程撞车。所以「成对」只在工程入口钉，不碰全局。

正确命令：

```sh
make toolchain        # 必须打印：TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)
JOBS=16 make debug    # toolchain 已是前置
JOBS=16 make test
JOBS=8  make release  # native 0.7.0 + -O2 → build/airouter-release
JOBS=8  make release-c99   # C99 后端（0.7.0 + v2，备用/对照，约 454 s）
# 换机器 / 显式指定：C6C 与 C6C_RT 必须成对一起传
C6C=/path/c6c/build/c6c C6C_RT=/path/c6c/lib/rt.c6 make debug
```

## 7. 提交门禁（四条全绿才提交）

```sh
make debug      # c6c native x86 后端（模块 DAG 并行 + 缓存）：-g -O1，静态 ELF
make release    # c6c native 0.7.0 + -O2 → 静态 ELF（C99 备用路径见 §6.2）
make test       # lint + web-assets-check + 逐模块 -test（并行）
make e2e        # 真进程端到端（含 MCP 与流式）
```

并行编译约定：

- 并行度用 `JOBS=N`（默认 `nproc`，c6c 侧钳到 16）：`JOBS=16 make debug`；
- 不要用 `make -j` 并行跑多个构建目标（c6c 工程锁会串行化，且会抢
  `build/`）；`make test` 已经内部并行；
- 新增源文件必须同时加进 `c6c.yaml` 的 `sources:`——否则 `c6c build`
  看不到它（`make debug` 会缺符号，属于门禁失败）。

提交信息写清用了哪些 C6 特性，例：

```
air.up: async TLS 1.3 client + 连接池

C6: async/await + c6_io 挂起, T!error/try, defer, Str 视图, foreach,
    interface, enum Error, test 块 x6
```

一个任务一个提交；不要混入无关格式化。
