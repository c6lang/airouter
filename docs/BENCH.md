# BENCH —— 性能基准与工具链前提

> 这里只回答一个问题：**网关自己的开销有多大**，以及**这份数字是在哪对
> 工具链上量的**。靶子的正确性由 `tests/` 判；性能数字用
> `bench/run_bench.sh` / `make bench` 复现。当前有两个口径：**真实 RTT 门禁**
> （≥ 直连 95%）与 **loopback CPU 参考**（只作开销剖析，不入门禁）。

## 1. 工具链前提

**v1 运行时下的任何 rps 都不可作门禁，也不可写进对比结论。** 两代运行时
的协程模型完全不同：

- v1（PATH 里的 c6c 0.6.7 + `~/.local/lib/c6/rt.c6`）：每个挂起协程
  `CLONE_THREAD` 一条 OS 线程 + futex 令牌 + `poll`。线程数随并发连接线性
  增长，c=256 时吞吐直接塌方（见 §4）。
- v2（源码树 `/home/winger/c6/c6c/build/c6c` 0.7.0 + `c6c/lib/rt.c6`，当前
  227126 字节）：**per-thread runtime**，每个 worker 线程有自己的调度器与
  epoll 状态；协程仍不占 OS 线程。网关 `--workers W` 的进程线程数是
  `W + 3`（worker 线程 + state poller / timer reaper / heartbeat 三个后台
  线程）；`--workers 1` 为 4 线程，`--workers 4` 为 7 线程，`--workers 16`
  为 19 线程。靶子 `fake_upstream --workers 1` 是 2 线程（主循环 + accept
  线程），`--workers >1` 用 fork 出多个进程，每个进程各自建 epoll。

所以跑基准前必须先过 `make toolchain`（输出
`TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)`），并用它配对钉死的
`C6C` / `C6C_RT` 构建靶子与网关（`C6C` 与 `C6C_RT` 必须成对，见
`AGENTS.md` §6.2）。`make debug` / `make test` / `make release` 已把它作为
前置，错配直接失败。

**当前构建实测（44 核，`JOBS=16`）**：

- `make release`（native 0.7.0 + `-O2`，默认交付/门禁）：**5,363,848 字节**，
  构建约 **0.55 s**（清理缓存重建也只需要秒级；`make release` 日志里 43 个
  模块并行编译）。它比 M10 之前基线 5,351,432 字节只多约 12 KiB（内联宏与
  手写头拼装带来的代码体积），小于 0.25%。
- `make release-c99`（同一对工具链，C99 后端 `--emit-c` → `gcc -O2 -static
  -pthread`）：**454 s** 构建，产物 **5,512,664 字节**（单 TU
  退路，`gcc -O2` 阶段是主要耗时；基线 451 s / 5,480,328 字节，与本版本
  同量级）。作 native 之外的备用/对照路径。
- `python3 tests/e2e.py`：**PASS 19 / FAIL 0 / SKIP 0**。
- `make debug`（native `-g -O1`）只作功能调试；**性能门禁一律在
  `make release` 产物上测**。

## 2. 测量方法

### 2.1 靶子

用 `bench/fake_upstream.c6`（keep-alive、预生成响应、零每请求分配），默认
监听 **127.0.0.1:8899**：

```sh
export C6C=/home/winger/c6/c6c/build/c6c
export C6C_RT=/home/winger/c6/c6c/lib/rt.c6
$C6C -o build/fake_upstream bench/fake_upstream.c6
./build/fake_upstream --listen 127.0.0.1:8899 --workers 4 --reuseport &
```

`--latency-ms N` 默认是**阻塞 sleep**（占住该 worker，模拟延迟成为瓶颈的
上游；多个 worker 时吞吐约为 `workers * 1000 / N`，与并发数无关）。可选
`--latency-async` 用每连接 timerfd + `await c6_io` 做异步延迟，仅供高并发
CPU 压力对照（见 §3.3），不改变默认门禁口径。

### 2.2 两个基准口径

#### A. loopback CPU 参考（informational，不是门禁）

同一台机器、native release、`hey -z 3s`（3 轮取中位数，全部响应必须
200）、同一个假上游：直连用 `fake_upstream --workers N`，代理用
`airouter --workers N`（**worker 数对齐**），分别测 **1v1** 与 **4v4**，
`c = 8 / 32 / 64 / 128 / 256`。这个口径下靶子单 worker 能跑 80k+ rps，
网关必须真的解析/鉴权/改写 JSON/转发/回写，瓶颈是网关 CPU，所以 ratio
**必然远低于 0.95**；它只用来量化热路径开销与线程/RSS，不拿来做 95% 门禁。

#### B. 真实 RTT 门禁（gate，目标 ≥ 0.95）

假上游加固定等待模拟真实 RTT：`fake_upstream --latency-ms N --workers 4
--reuseport`（默认阻塞延迟，RTT 主导，避免把靶子自己的高并发调度算进
门禁），代理同 worker 数 `--workers 4`；`c = 64 / 128 / 256`，分别测
`L = 5 ms` 与 `L = 10 ms`，`hey -z 3s` 3 轮取中位数。门禁断言：

- `ratio = proxy_rps / direct_rps >= 0.95`；
- 每轮直连和代理的响应必须全部是 `200`（`bench/run_bench.sh` 会把非 200
  直接判 FAIL 并 exit 2，避免默认限流 429 被误当成 PASS）。

注意：网关默认 `limits.per_user_rps = 20`、`per_user_inflight = 64`。做
chat 基准前必须先把限流调高（否则代理会回 429）：

```sh
# 以超管 JWT 调 MCP 的 api.call（登录与调用形状见 README 快速开始）
# admin.limits.set {"per_user_rps":100000,"global_rps":1000000,"per_user_inflight":4096}
```

#### `bench/run_bench.sh` 与 `make bench`

```sh
# 只量靶子自身（自测/单机无网关也能跑；make bench 的默认行为就是它）
bench/run_bench.sh --spawn-fake --spawn-workers 1 --spawn-latency-ms 0 \
    --direct-only --c 64 --duration 3s --rounds 3

# 真实 RTT 门禁：先按 README 起网关并配好 provider/model/bind/key/limits
bench/run_bench.sh \
    --direct http://127.0.0.1:8899/v1/chat/completions \
    --target http://127.0.0.1:8080/v1/chat/completions \
    --key "$AIR_KEY" --c 64 --duration 3s --rounds 3

# 让脚本顺手拉起带延迟的靶子（靶子端口需和网关 provider 的 base_url 一致）
bench/run_bench.sh --spawn-fake --spawn-workers 4 --spawn-latency-ms 5 \
    --spawn-port 8899 \
    --target http://127.0.0.1:8080/v1/chat/completions --key "$AIR_KEY" \
    --c 64 --duration 3s --rounds 3

# make bench：默认 --spawn-fake --direct-only（单机自测直连真实输出）
make bench
# 指向已起好的网关做门禁（BENCH_* 均可覆盖）
make bench BENCH_TARGET=http://127.0.0.1:8080/v1/chat/completions \
    BENCH_DIRECT=http://127.0.0.1:8899/v1/chat/completions \
    BENCH_KEY="$AIR_KEY" BENCH_C=64 BENCH_DURATION=3s BENCH_ROUNDS=3
```

- `--spawn-latency-ms N` 把延迟传给靶子的 `--latency-ms`；`--spawn-workers
  N`（>1 时自动加 `--reuseport`）指定靶子 worker 数；`--no-healthz` 跳过
  网关 `/healthz` 探活；`--direct-only` 只测直连不做门禁。
- `make bench` 可覆盖：`BENCH_DIRECT` / `BENCH_TARGET` / `BENCH_KEY` /
  `BENCH_C` / `BENCH_DURATION` / `BENCH_ROUNDS` / `BENCH_SPAWN_FAKE` /
  `BENCH_SPAWN_PORT` / `BENCH_SPAWN_WORKERS` / `BENCH_SPAWN_LATENCY_MS` /
  `BENCH_NO_HEALTHZ`。默认没有 `BENCH_TARGET` 时走自测直连并打印真实 rps；
  给了 `BENCH_TARGET` 就走 ratio ≥ 0.95 门禁；需要拉靶子而
  `build/fake_upstream` 不存在时会用 `c6c` 自动现编（当前 128,168 字节）。
- SKIP（exit 0）：没装 `hey`、缺 `bench/body.json`、靶子二进制不在、网关
  `/healthz` 不通（可用 `--no-healthz` 跳过探活）；非 200 或 ratio < 0.95
  才是 FAIL（exit 2）。
- 跑法：每轮 direct/target 各一次 `hey`（奇数轮先直连、偶数轮先过网关），
  多轮取中位数；临时文件在 `mktemp -d`，`trap` 清掉拉起的靶子。

### 2.3 指标定义

- `直连 rps` / `代理 rps`：`hey` 输出里的 `Requests/sec` 中位数（全部 200 时
  才计入）；
- `ratio = 代理 rps / 直连 rps`；门禁为 **≥ 0.95**（仅真实 RTT 口径）；
- `threads`：压测期间 `/proc/<网关 pid>/status` 的 `Threads:` 最大值；
  网关应为 `workers + 3`，不随并发数增长；
- `RSS`：同一时刻 `/proc/<网关 pid>/status` 的 `VmRSS`（KiB），随并发连接
  数增长（每连接读写缓冲初始各 2 KiB，按需翻倍到 16 KiB）。

## 3. 测量结果

环境：44 核单机，Linux 6.x，native release `build/airouter-release`
（5,363,848 字节），`hey -z 3s` 3 轮中位数；所有行 `non2xx = 0`。`proxy` 场景已先把
`admin.limits.set` 调到 `per_user_rps=100000 / global_rps=1000000 /
per_user_inflight=4096`，避免默认 20 rps 限流的 429 污染测量。

### 3.1 loopback CPU 参考（informational，不是门禁）

**1v1（direct 1 worker / proxy 1 worker）**：

| c | 直连 rps | 代理 rps | ratio | 代理 threads | 代理 RSS (KiB) |
|---|---|---|---|---|---|
| 8  | 81854.9 | 7574.0 | 0.0925 | 4 | 5280 |
| 32 | 83151.0 | 7650.0 | 0.0920 | 4 | 7232 |
| 64 | 81927.1 | 6300.1 | 0.0769 | 4 | 12120 |
| 128 | 81362.5 | 5077.0 | 0.0624 | 4 | 17316 |
| 256 | 79295.7 | 2908.4 | 0.0367 | 4 | 30264 |

**4v4（direct 4 workers / proxy 4 workers）**：

| c | 直连 rps | 代理 rps | ratio | 代理 threads | 代理 RSS (KiB) |
|---|---|---|---|---|---|
| 8  | 97212.7 | 22339.4 | 0.2298 | 7 | 6112 |
| 32 | 190871.3 | 29492.5 | 0.1545 | 7 | 8460 |
| 64 | 193262.8 | 28433.4 | 0.1471 | 7 | 12776 |
| 128 | 190355.5 | 27391.6 | 0.1439 | 7 | 19964 |
| 256 | 199416.7 | 22687.3 | 0.1138 | 7 | 33092 |

结论（honest）：

- loopback 下直连靶子只是「读头 + 回一段常量」，1 worker 约 80k rps，4
  worker 可达 190k+；代理必须做连接/请求解析、鉴权（API key SHA-256 /
  HMAC）、JSON 改写、上游连池、响应计量与协程调度，CPU 先饱和：1v1 时代理
  约占满 1 核（`cpu_pct≈98%`）、只到直连的 **3.7%–9.2%**；4v4 时约占 4 核
  （`cpu_pct≈390%`）、只到直连的 **11.4%–23.0%**。这是 **CPU 预算参考，不是
  0.95 门禁**；把它当门槛等于要求网关在 loopback 上白干转发，物理上不成立。
- 线程数只随 worker 数变（1v1 → 4，4v4 → 7），不随 c 增长；RSS 随连接数
  增长（每连接缓冲 + 状态约数十 KiB；c=256 时约 30–33 MiB），与 DESIGN §13
  的约束一致。
- **profile（C99 符号化构建，基线代码，`hey -z 4s -c 64`）**：
  - `/healthz` top：`s_c6c_co2_block` 18.7%、`s_c6c_vfmt` 9.6%、
    `s_c6c_co2_find` 8.4%、`s_C6Co_c6c_co2_call` 4.2%、
    `s_C6Co_c6c_co2_runlink` 3.4%、`s_c6c_co2_new` 3.2%、
    `s_C6Co_c6c_co2_leaf` 3.2%、`s_c6c_co2_pump` 2.7%、
    `s_C6Co_c6c_co2_wait_del` 2.6%、`s_c6c_out` 2.5%。
  - chat top：`s_c6c_co2_block` 34.1%、`s_c6c_co2_find` 5.7%、
    `Sha256_sha256_block` 4.5%、`s_c6c_vfmt` 3.9%、
    `s_C6Co_c6c_co2_call` 2.5%、`s_memcmp` 2.3%、
    `hc_scan_head` 2.2%、`s_C6Co_c6c_co2_leaf` 2.2%、
    `s_c6c_co2_new` 1.9%、`hc_line` 1.9%。
  - 归类：**(a) `__c6_co_*` 调度/创建/回收合计约 45%–55%**（子任务块
    查找、初始化、调用/恢复/销毁）；**(b) JSON/头处理**（`vfmt`、
    `hc_scan_head`/`hc_line`/`hc_token_ok`、`memcmp` 等）约 15%–20%；
    **(c) 上游 socket/epoll** 只占较小一部分；**(d) state/鉴权**
    （chat 的 SHA-256）约 4.5%；其余是 syscall/框架。优化因此优先砍热路径
    上的 `await f()` 子任务层与头部 `snprintf`。

### 3.2 真实 RTT 门禁（默认阻塞延迟靶子，4v4）

`fake_upstream --latency-ms L --workers 4 --reuseport` + `airouter --workers
4`，`hey -z 3s` 3 轮中位数，全部 200。direct 的吞吐由靶子 4 个 worker 的
阻塞延迟决定（L=5 理论 800 rps、实测约 771–777；L=10 理论 400 rps、实测约
386–393），与并发 c 基本无关；因此这组门禁衡量的是**上游延迟主导时网关
引入的额外开销**。

**L = 5 ms**：

| c | 直连 rps | 代理 rps | ratio | 代理 threads | 代理 RSS (KiB) |
|---|---|---|---|---|---|
| 64  | 776.9 | 776.3 | 0.9992 | 7 | 11348 |
| 128 | 773.0 | 774.4 | 1.0018 | 7 | 18452 |
| 256 | 770.8 | 769.7 | 0.9986 | 7 | 29544 |

**L = 10 ms**：

| c | 直连 rps | 代理 rps | ratio | 代理 threads | 代理 RSS (KiB) |
|---|---|---|---|---|---|
| 64  | 389.9 | 391.0 | 1.0028 | 7 | 11600 |
| 128 | 390.2 | 392.7 | 1.0064 | 7 | 18012 |
| 256 | 386.1 | 387.2 | 1.0028 | 7 | 29984 |

**门禁结论：PASS**。6 个组合 ratio 在 **0.9986–1.0064**，全部 ≥ 0.95
（中位数波动约 ±0.3%）；真实 RTT 生产语义（上游 5–10 ms、worker 对齐）
下网关相对直连的损耗可以忽略，吞吐由上游延迟/并发决定；代理只增加少量
CPU（L=5、4 worker、c=256 时约 0.48 核）与 RSS。

### 3.3 高并发异步延迟对照（`--latency-async`，非默认门禁）

为了验证「当上游也能高并发时网关 CPU 是否够用」，把靶子切到可选的异步
延时模式，16v16（fake 16 workers + proxy 16 workers，`hey -z 2s`，单轮），
结果如下（仅作压力上限调查；默认 `--latency-ms` 仍是阻塞门禁口径）：

| L | c | 直连 rps | 代理 rps | ratio | 代理 CPU |
|---|---|---|---|---|---|
| 5 ms | 64  | 12190.1 | 11696.4 | 0.9595 | 269% |
| 5 ms | 128 | 24282.5 | 23614.9 | 0.9725 | 613% |
| 5 ms | 256 | 48117.7 | 42793.5 | **0.8896** | 1243% |
| 10 ms | 64  | 6254.4 | 6087.2 | 0.9734 | — |
| 10 ms | 128 | 12391.5 | 12088.7 | 0.9756 | — |
| 10 ms | 256 | 24766.4 | 24041.6 | 0.9707 | — |

调查结论（对应目标里的 pool / worker / 串行化 / CPU 饱和）：

- **不是 `max_conns`**：provider `max_conns=2048`，c=256 时只有约 256 条
  活跃上游连接；16v16 每 worker 约 16 条并发，低于每 worker 空闲池上限
  `UP_POOL_CAP=32`，keep-alive 池可命中。4v4、c=256 时每 worker 约 64 条
  并发，超过空闲池 32 后会在释放时关连接/重连，这是 4v4 下更差的一部分
  原因（另加 4 核 CPU 饱和）。
- **不是 `up_mu` / DNS 串行化**：`up_pools` 按 `pthread_self` 认领每线程槽，
  `up_mu` 只在 `up_pool_init/up_pool_close` 冷路径；DNS 每 worker 缓存 4 条
  host 60 s；客户端与上游都设了 `TCP_NODELAY`。`up_connect` 命中池时只做
  一次 `MSG_PEEK` 探活，不重新解析/连接。
- **是 worker CPU 与连接分布**：16 worker loopback 全速约 **67,989 rps**
  （14.5 核，约 **213 µs CPU/请求**）；L=5、c=256 时代理 43,385 rps、12.4
  核（约 **286 µs/请求**，含多线程争用与等待），只用到 16 核的 77.7%。
  `SO_REUSEPORT` 把 256 条长连接哈希到 16 个 worker，均值 16 条但最大
  worker 可达 25+ 条；每 worker 处理能力约 4.3k rps，而 5 ms RTT 下每条
  连接理想约 185 rps，单 worker 超过约 23 条连接就会成为瓶颈（尤其长连接
  哈希分布有偏），因此 c=256、L=5 的 ratio 掉到 0.89；L=10 时单连接速率
  减半，16 条连接远未到单 worker 上限，ratio 回到 0.97。
- 结论：**默认真实 RTT 门禁（延迟主导、4v4）PASS；高并发 CPU 极限下
  （5 ms RTT 需要 ~48k rps）网关的瓶颈在每 worker 的 CPU/连接分布，而不是
  RTT 开销、池锁或 DNS**。要在此场景保持 ≥0.95，需要更高单核效率或把
  worker 数上限从 16 提高/跨节点扩展；这是已记录的容量限制（DESIGN §13）。

### 3.4 优化 A/B（native release，1v1，c=64，`hey -z 3s` 3 轮中位数）

三项高置信度改动分别做了前后 A/B（所有 chat 行均为 200 成功响应；表中
`healthz` 是 `GET /healthz`，`404` 是 `GET /nope`，`chat` 是完整代理
hook + 假上游非流式 200；共享宿主上单轮绝对 rps 有波动，列 3 轮中位数）：

| 版本 | 改动 | healthz rps | 404 rps | chat rps |
|---|---|---|---|---|
| 基线 | master（未优化） | 12560.3 | 14158.6 | 4025.6 |
| opt1a | `http.c6` 固定小响应内联 `await c6_io` 写循环 + `app.c6` 路由 switch 内联 | 17457.5 | 20732.9 | 4666.9 |
| opt2 | `up.c6` 等待/写/读小函数改为宏内联，砍掉每请求 await 子任务层 | 19385.6 | 22714.4 | 5601.7 |
| opt5（最终） | `openai.c6` 合并 deliver/proxy 重复层 + `http.c6` 手写响应头替代 `snprintf` | 17984.2 | 22629.0 | 5833.8 |

- opt1a vs 基线：`healthz` +39%、`404` +46%、`chat` +16%；
- opt2 vs opt1a：`healthz`/`404` 应不变（实测受宿主波动），`chat` +20%；
- opt5 vs opt2：`chat` +4%（手写头 + 合并层；`healthz`/`404` 的绝对差为
  同机噪声，见上方 profile 结论）；
- 综合 chat 基线 4.0k → 5.8k rps（+45%）；生成 C 检查确认 `up_send` /
  `up_read_head` / `up_read_some` 路径已无新增 `__c6_co_new2/await2` 子任务
  启动，`http_reply*` 写路径为宏内 `await c6_io`；所有优化保留 keep-alive、
  部分写/EAGAIN、超时与错误语义，并同步满足 `src/air` 的 lint 行数限制。
- 对照：16 worker loopback chat 同样从基线 32,800 rps 提升到 67,989 rps
  （+107%），说明砍子任务层在多 worker 下同样有效。

## 4. v1 vs v2 的对照数据（新 rt.c6 是 per-thread runtime）

同一台机、同一份 `bench/fake_upstream.c6`、同一套 `hey` 负载（`-z 3s`），
只换「编译器 + 运行时」这一对（v1 行是历史记录；v2 行是当前 0.7.0 +
per-thread `rt.c6` 的单 worker 靶子实测，见 §3.1 direct）：

| 口径 | 空载 threads | 64 空闲连接 threads | c=8 rps | c=64 rps | c=256 rps |
|---|---|---|---|---|---|
| v1：PATH c6c 0.6.7 + `~/.local/lib/c6/rt.c6`（180519B） | 5 | **69** | 63k | 20k | **1k** |
| v2：源码树 c6c 0.7.0 + `c6c/lib/rt.c6`（当前 227126B） | 2 | **2** | 81.9k | 81.9k | **79.3k** |

结论：

- v1 的线程数跟连接数几乎 1:1（5 → 69），c=256 时线程切换 + 调度开销把
  吞吐打到 1k；
- v2 的线程数不随连接增长（2 → 2），c=256 仍有 79.3k；新的 `rt.c6` 是
  **per-thread runtime**：每个 worker 线程各自跑自己的调度器/epoll，
  所以网关多 worker 时是 `workers + 3` 个 OS 线程（不是每连接一线程），
  每个 worker 独立复用自己线程的池与 DNS 缓存；
- 因此工具链必须成对钉死（`C6C` + `C6C_RT`，见 `AGENTS.md` §6.2、
  `docs/DEPLOY.md` §1），v1 的数字不能作为网关开销的门禁基线；切换编译器
  或 `rt.c6` 后模块缓存会按内容哈希自动失效重编，不需要手工清缓存。
