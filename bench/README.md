# bench —— 基准（M10）

这一层只回答一个问题：**网关自己的开销有多大**。同一份负载分别打到「直连
上游」和「过网关」，比 rps。上游的**正确性**由 `tests/fake_upstream.py` 判
（脚本化 200/SSE/429/断流/慢响应），不在这里重复；这里的靶子只有一个要求：
**够快，别成为瓶颈**。

| 文件 | 干什么 |
| --- | --- |
| `fake_upstream.c6` | 吞吐靶子：keep-alive + 预生成响应 + 零每请求分配 |
| `body.json` | 压测用的请求体（`hey -D`） |
| `run_bench.sh` | 跑 hey、算 ratio、出门禁结论 |

## 构建与自测

```sh
c6c -o build/fake_upstream bench/fake_upstream.c6     # 单文件构建
./build/fake_upstream --listen 127.0.0.1:8899 --workers 1 &
curl -sS -X POST http://127.0.0.1:8899/v1/chat/completions -d @bench/body.json
hey -m POST -D bench/body.json -T application/json -c 32 -z 3s \
    http://127.0.0.1:8899/v1/chat/completions
```

注意 `c6c build` 是**按 `c6c.yaml` 构建整个项目**（`c6c build <file> -o x`
不存在，会报「未知选项 -o」并忽略 file）；单文件要写 `c6c -o <out> <file>`。

### 实测（44 核，`hey -z 3s`）

| 工具链 | 1 worker, c=32 | 1 worker, c=64 | 4 worker, c=64 |
| --- | --- | --- | --- |
| c6c 0.7.0 + v2（当前 per-thread rt.c6） | **83.2k rps** | **81.9k rps** | **193.3k rps** |
| c6c 0.6.7 + v1（历史对照） | 14.7k rps | — | — |

网关 1v1 代理 loopback chat 约 6.3k rps（4v4 约 28.4k），瓶颈是网关 CPU，
ratio 远低于 0.95；真实 RTT（假上游阻塞延迟 5/10 ms、4v4）门禁 ratio 为
0.9986–1.0064（全部 ≥0.95）。完整表格、profile 与优化 A/B 见
`docs/BENCH.md` §3。
自测指标（单 worker ≥ 30k、2 worker ≥ 60k）在 **c6c 0.7.0** 下达标，0.6.7 下
不达标。原因是运行时不是本文件的锅：

- 0.6.7 的 async 运行时是**每任务一个 clone 线程 + futex 令牌交接**，`co
  fu_serve_conn` 就是一条连接一个线程，每次 `await` 两次线程切换；c=64 时线程
  数是连接的 1 倍以上，还会撞上 1.2k rps 的悬崖。
- 0.7.0 换成单线程 epoll 调度器，await 就是一次挂起/恢复。
- 另外 `src/air/*.c6` 用 0.6.7 根本编译不过（`'str_eq' 未声明` 之类），项目
  的工具链实际是 0.7.0+，所以门禁基线按 0.7.0 定。

### 写这个文件时踩到的坑（改热路径前先看）

**`await f()` 每次调用都会建子任务**：c6 里 `await f(...)` 每调用一次都要建一个
子任务块（挂父链、调度、恢复、销毁）。v2 运行时已经修掉了任务块的泄漏并做复用，
但**调度/块管理开销仍在**；延迟敏感的热路径应避免多余 `async` 层，零子任务写法
是把 `await c6_io` 直接内联在宏里（`FU_READ_AT` / `FU_SEND_SEGS` /
`FU_DELAY_AT`）。实测同一次「等可读 + read + 等可写 + write」的往返，内联在
调用方函数体里 15 us，包一层 `await` 100 us——每请求多 100 us 直接把单 worker
从 80k 摁到 1.5k。所以热路径上的 await 都是宏文本展开，错误路径（404/431/大
body）才用 `await`。网关 `src/air/{http,up,openai,app}.c6` 的热路径也按同一
原则改成了宏内联，见 `docs/BENCH.md` §3.4。

## `fake_upstream.c6`

```
--listen 127.0.0.1:8899   监听地址（默认 127.0.0.1:8899）
--workers N               进程数（默认 1；>1 时父进程 fork + 收尸 + 转发信号）
--reuseport               SO_REUSEPORT（多个进程抢同一个端口）
--latency-ms N            回响应前等 N 毫秒（默认**阻塞**该 worker；门禁口径）
--latency-async           延迟改用每连接 timerfd + await 异步等待（CPU 压力对照）
--fail-every N            每第 N 个请求回 503（注入错误率）
--stream                  SSE 响应（Transfer-Encoding: chunked）
--chunks N                SSE 的 data 块数（默认 3，上限 64）
```

- `--latency-ms` 默认阻塞 sleep：每个 worker 串行，4 worker + 5 ms 的直连
  吞吐约 770 rps（与并发 c 无关），用来做真实 RTT 门禁的延迟主导靶子；
  `--latency-async` 走 `FU_DELAY_AT` 宏（独立 timerfd、直接在当前连接协程
  `await c6_io`，不再多包 async 子任务），延迟期间只挂起该连接，高并发下能
  把网关每 worker CPU 顶到饱和，供容量调查用（见 `docs/BENCH.md` §3.3）。
- 只认 `POST /v1/chat/completions`，别的一律 404 后关连接；**不解析 body**
  （按 `Content-Length` 吃掉就丢），所以测的是网关，不是 JSON 解析器。
- 响应在启动期预生成好（头 + 体拼成一整块），`Content-Length` 精确，稳态
  请求路径上一次分配都没有；每连接 8 KiB 输入缓冲在协程帧里，随连接回收。
- keep-alive 是硬要求：`hey` 默认复用连接，靶子要是 `Connection: close`，
  测出来的就是 TCP 握手速度而不是网关开销。`Connection: close` 和 HTTP/1.0
  也会照办（回完就关）。
- 启动打印 `listen 127.0.0.1:8899 workers=N`；`SIGINT`/`SIGTERM` 干净退出
  （父进程先转发给 worker，`waitpid` 收尸后自己退，退出码 0）。
- 不管别的：TLS、HTTP/2、chunked 请求体、`/healthz`、逐请求日志都不做。

## `run_bench.sh` 与 `make bench`

```sh
# 完整门禁（真实 RTT 口径，ratio = proxy/direct，< 0.95 → GATE FAIL / exit 2）
bench/run_bench.sh --direct http://127.0.0.1:8899/v1/chat/completions \
                   --target http://127.0.0.1:8080/v1/chat/completions \
                   --key sk-xxx --c 64 --duration 3s --rounds 3

# 只量靶子自己（自测/单机无网关；不做门禁）
bench/run_bench.sh --spawn-fake --spawn-workers 1 --spawn-latency-ms 0 \
                   --direct-only --c 64 --duration 3s --rounds 3

# 真实 RTT 门禁并顺手拉起带延迟靶子
bench/run_bench.sh --spawn-fake --spawn-workers 4 --spawn-latency-ms 5 \
                   --spawn-port 8899 \
                   --target http://127.0.0.1:8080/v1/chat/completions \
                   --key "$AIR_KEY" --c 64 --duration 3s --rounds 3

# make bench 默认等于 --spawn-fake --direct-only；给 BENCH_TARGET 即做门禁
make bench
make bench BENCH_TARGET=http://127.0.0.1:8080/v1/chat/completions \
    BENCH_DIRECT=http://127.0.0.1:8899/v1/chat/completions \
    BENCH_KEY="$AIR_KEY" BENCH_C=64 BENCH_DURATION=3s BENCH_ROUNDS=3
```

- 两个口径：**loopback CPU 参考**（N 个 fake worker 直连 vs 同 N 个
  airouter worker 代理，c=8..256）只作开销剖析，ratio 远低于 0.95；
  **真实 RTT 门禁**（fake `--latency-ms` 5/10 ms + `--workers 4 --reuseport`
  vs 代理 4 workers，c=64/128/256）要求 ratio ≥ 0.95。默认 `make bench`
  无 `BENCH_TARGET` 时走直连自测，打印真实 rps 并 `SKIP: --direct-only`。
- **先调高限流**：网关默认 `per_user_rps=20 / per_user_inflight=64`，基准前用
  `admin.limits.set` 调高（如 `per_user_rps=100000, global_rps=1000000,
  per_user_inflight=4096`），否则代理返回 429。脚本会检查每轮状态码，任何
  非 200 直接 `exit 2`，不会把限流误算成 PASS。
- 每轮 direct / target 各跑一次 hey（奇数轮先直连、偶数轮先过网关，压掉漂移），
  多轮取**中位数**，打印轮次 / direct rps / target rps / ratio。
- 头部打印 `nproc`、内核版本、负载体、`spawn_workers` / `spawn_latency_ms`，
  以及两个进程的 `%cpu` / RSS（KB）——`--pid-direct` / `--pid-target` 可显式
  给，不给就按端口从 `ss -ltnp` 里找，找不到就留空。
- 退出码：`0` = PASS 或 SKIP，`2` = FAIL。SKIP 的情况：没装 `hey`、缺负载
  文件、靶子二进制不在、网关 `/healthz` 不通（`--no-healthz` 可跳过探活）。
  压测工具缺失不该拦 CI，所以 SKIP 一律 exit 0 并把原因打出来；测出非 200
  或 ratio < 0.95 才 exit 2。
- 临时文件放 `mktemp -d`，`trap` 清掉；`--spawn-fake` 拉起的靶子在同一个 trap
  里 kill，脚本退出后不留后台进程。
- `make bench` 在需要靶子且 `build/fake_upstream` 不存在时会用 `c6c` 现编；
  可覆盖参数：`BENCH_DIRECT` / `BENCH_TARGET` / `BENCH_KEY` /
  `BENCH_C` / `BENCH_DURATION` / `BENCH_ROUNDS` / `BENCH_SPAWN_FAKE` /
  `BENCH_SPAWN_PORT` / `BENCH_SPAWN_WORKERS` / `BENCH_SPAWN_LATENCY_MS` /
  `BENCH_NO_HEALTHZ`（默认值见 Makefile）。

依赖只要 `hey`（`apt install hey` 或
`go install github.com/rakyll/hey@latest`）和 `curl`。

## 两个后端与运行时版本（2026-02 实测；C99 的 async 帧已于 c6c `7099dcb` 修复）

**C99 后端（`--emit-c`）到底能不能用**，取决于两件事，都和本文件无关：

1. `-c` 的单 TU 产物**按设计不带运行时**（`c6c --help`：`-c` 不挂 `lib/rt.c6`），
   于是 `printf`/`malloc`/`pthread_create` 全变成未声明的 `s_*`，gcc 直接编不过。
   要出「能 gcc 编、能链接」的 C，去掉 `-c`：

   ```sh
   c6c --emit-c -o /tmp/fu.c bench/fake_upstream.c6      # 含自带运行时
   gcc -O2 -static -pthread -w /tmp/fu.c -o /tmp/fu_rel -lm
   ```

   `fake_upstream.c6` 自己声明了 `c6_io` / `C6_CO_EV_*` / `__c6_co_run`，
   所以两个后端都不需要 `-include scripts/rt_abi.h` 那层垫片。

2. **协程调度器版本跟着编译器走**：c6c 按 `$C6C_RT` → `<bin>/../lib/rt.c6`
   → `<bin>/../c6c/lib/rt.c6` 的顺序找 `rt.c6`。0.6.7（安装在
   `~/.local`）挂的是旧的 **v1** 运行时（每个协程 `clone(CLONE_THREAD)` +
   futex 令牌 + poll(64)），0.7.0（源码树 `c6c/build/c6c`）挂的是 **v2**
   （单线程状态机 + 裸 `epoll` syscall）。测出来正好是两种形状：

   | 构建 | c=256 线程 | strace | c=8 / 64 / 256 rps |
   | --- | --- | --- | --- |
   | 0.6.7 native（v1） | 200 | futex 96.9%，无 epoll | 33.9k / 0.8k / 0.48k |
   | C99→gcc（v1） | 134~279 | futex 96.9%，无 epoll | 6.7k / 5 / 0.5k（不稳） |
   | 0.7.0 native（v2） | 2 | epoll_wait/epoll_ctl，无 futex | 76k / 77k / 62k |

   结论：**gcc 有没有 epoll 不重要**，运行时根本不用 libc 的 epoll
   （v2 走 `syscall(232/233/291)`，v1 根本没有 epoll 路径）。

   上一条「0.7.0 的 C99 后端对 `async` 直接报『async 帧在任务里，该后端未实现』」
   是**修复前**的观测；c6c 提交 `7099dcb`（改 `c6c/src/c99.c6` 与
   `c6c/src/parse_toplevel.c6`，重建 `c6c/build/c6c`）补齐了 C99 后端的 async
   帧（任务帧 ABI `uint64_t f(p0,p1,p2,...)`、`rbp=(unsigned char*)p1`、写槽
   `rbp-16/-32/-48`、`if(p2) goto L<async_dispatch>`），所以 `make release-c99`
   与 `make release` 现在用**同一对工具链**（0.7.0 + v2 `rt.c6`）：C99 产物
   （5,512,552 字节静态 ELF，构建约 453 s）实测能跑 `/healthz` 与
   同连接两次 keep-alive。默认交付与性能门禁仍走 native（5,363,848 字节、
   构建约 0.55 s）；LLVM 与汇编后端的 async 仍被拒绝。当前 `rt.c6` 是
   **per-thread runtime**（每个 worker 线程自己的调度器/epoll，`C6C` 与
   `C6C_RT` 必须配对，切换时缓存按内容哈希自动失效）。
