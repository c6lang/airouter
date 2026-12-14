# BENCH —— 性能基准与工具链前提

> 这里只回答一个问题：**网关自己的开销有多大**，以及**这份数字是在哪对
> 工具链上量的**。靶子的正确性由 `tests/` 判；性能曲线的骨架先立在这里，
> 待填的格子用 `bench/run_bench.sh` 跑出来再填。

## 1. 工具链前提

**v1 运行时下的任何 rps 都不可作门禁，也不可写进对比结论。** 两代运行时
的协程模型完全不同：

- v1（PATH 里的 c6c 0.6.7 + `~/.local/lib/c6/rt.c6`）：每个挂起协程
  `CLONE_THREAD` 一条 OS 线程 + futex 令牌 + `poll`。线程数随并发连接线性
  增长，c=256 时吞吐直接塌方（见 §4）。
- v2（源码树 `/home/winger/c6/c6c/build/c6c` 0.7.0 + `c6c/lib/rt.c6`）：
  单线程状态机 + epoll，协程不占 OS 线程。

所以跑基准前必须先过 `make toolchain`（输出
`TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)`），并用它 `export` 的 `C6C` /
`C6C_RT` 构建靶子与网关。`make debug` / `make test` / `make release` 已把它
作为前置，错配直接失败。

**release 路线与门禁口径**：0.7.0 + v2 下 native 与 C99 两个后端都支持
async 帧。默认交付与性能门禁走 `make release`（native 0.7.0 + `-O2`，产物
`build/airouter-release` 约 2,670,120 字节）；`make release-c99`（同一对
工具链，C99 后端经 gcc 编译，构建约 251 s，产物约 3,659,328 字节）作
native 之外的备用/对照路径。`make debug`（native `-g -O1`）只作功能调试。
**性能门禁一律在 `make release` 产物上测**。

## 2. 测量方法

### 2.1 靶子

用 `bench/fake_upstream.c6`（keep-alive、预生成响应、零每请求分配），默认
监听 **127.0.0.1:8899**：

```sh
# 用钉死的那对工具链构建（等价于 make debug 导出的 C6C / C6C_RT）
C6C=/home/winger/c6/c6c/build/c6c \
C6C_RT=/home/winger/c6/c6c/lib/rt.c6 \
    $C6C -o build/fake_upstream bench/fake_upstream.c6
./build/fake_upstream --listen 127.0.0.1:8899 --workers 1 &
```

### 2.2 hey 命令

负载固定 `bench/body.json`，POST 到 `/v1/chat/completions`：

```sh
# 直连靶子
hey -m POST -D bench/body.json -T application/json -c 64 -z 10s \
    http://127.0.0.1:8899/v1/chat/completions

# 过网关（网关监听 127.0.0.1:8080，按需加 -H "authorization: Bearer sk-..."）
hey -m POST -D bench/body.json -T application/json -c 64 -z 10s \
    -H "authorization: Bearer $AIR_KEY" \
    http://127.0.0.1:8080/v1/chat/completions
```

每档并发 `c` 跑多轮，直连 / 代理交替先后，取**中位数**（`bench/run_bench.sh`
已封装：奇数轮先直连、偶数轮先过网关，默认 3 轮）。

### 2.3 指标定义

- `直连 rps` / `代理 rps`：`hey` 输出里的 `Requests/sec` 中位数；
- `ratio = 代理 rps / 直连 rps`，门禁为 **≥ 0.95**（低于即 GATE FAIL）；
- `threads`：跑压测时读 `/proc/<网关 pid>/status` 的 `Threads:`；
- `RSS`：`ps -o rss= -p <网关 pid>`（KiB）。

## 3. 待填曲线表

> 空白表：用 `bench/run_bench.sh` 在 v2 工具链上逐档跑完再填。每档记录
> 网关进程的 threads 与 RSS（应当与并发数无关）。

| c | 直连 rps | 代理 rps | ratio | 进程 threads | RSS (KiB) |
|---|---|---|---|---|---|
| 8  |  |  |  |  |  |
| 32 |  |  |  |  |  |
| 64 |  |  |  |  |  |
| 128 |  |  |  |  |  |
| 256 |  |  |  |  |  |

## 4. v1 vs v2 的对照数据

同一台机、同一份 `bench/fake_upstream.c6`、同一套 `hey` 负载（`-z 3s`），
只换「编译器 + 运行时」这一对：

| 口径 | 空载 threads | 64 空闲连接 threads | c=8 rps | c=64 rps | c=256 rps |
|---|---|---|---|---|---|
| v1：PATH c6c 0.6.7 + `~/.local/lib/c6/rt.c6`（180519B） | 5 | **69** | 63k | 20k | **1k** |
| v2：源码树 c6c 0.7.0 + `c6c/lib/rt.c6`（214430B） | 2 | **2** | 71.3k | 74.1k | **59.1k** |

结论：

- v1 的线程数跟连接数几乎 1:1（5 → 69），c=256 时线程切换 + 调度开销把
  吞吐打到 1k；
- v2 的线程数不随连接增长（2 → 2），c=256 仍有 59.1k；
- 因此工具链必须成对钉死（见 `AGENTS.md` §6.2、`docs/DEPLOY.md` §1），
  v1 的数字不能作为网关开销的门禁基线。
