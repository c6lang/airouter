# airouter

OpenAI 兼容的推理网关，C6 编写，单文件静态 ELF 交付。

对外暴露 `/v1/chat/completions`、`/v1/responses`、`/v1/models`，把请求按模型
路由到多个上游 provider（OpenAI 兼容协议），管住鉴权、配额、限流、计量与
管理面（HTTP + MCP）。设计与边界见 [docs/DESIGN.md](docs/DESIGN.md)，编码规范
见 [AGENTS.md](AGENTS.md)，里程碑见 [TODO.md](TODO.md)。

**当前状态：M0 骨架**。所有模块的公开签名与 DESIGN §5 一致、可编译、带
`test` 块；`app` 里有一条能跑的最小连接循环（`/healthz` 真返回 200，其余
路径按路由表打到各模块的桩上，回 501）。业务逻辑从 M1 起逐个填。

## 快速开始

```sh
# c6c 工程清单（c6c.yaml）已生成；换机器时按需改 include 里的 C6 源码树路径
make debug      # c6c build       → build/airouter（原生后端，静态 ELF）
make test       # c6c test + 逐模块 -test（绕开单进程 512 块上限）
make release    # C99 后端 + gcc -static → build/airouter-release
make link-audit # 两个产物都必须静态、无 NEEDED / 无 INTERP
```

跑起来看看：

```sh
./build/airouter --listen 127.0.0.1:8080
curl -i http://127.0.0.1:8080/healthz          # 200 {"ok":true}
curl -i -X POST http://127.0.0.1:8080/v1/chat/completions -d '{}'
                                              # 501（M7 才实现转发）
```

## 并行构建

并行度统一走 `JOBS`，默认 `min(nproc, 16)`，可以 `JOBS=N make debug`（或
`make JOBS=N debug`）覆盖；`make debug` 会把它传给 `c6c build -j N`，
`make release` / `make test` 会把它传给脚本里的 `xargs -P`。

**不要用 `make -j` 并行多个目标**：`c6c` 的 `.c6c.lock` 只把同一清单目录的
`build`/`test`/`check` 串起来，两个 c6c build 并行会抢同一个 `build/` 与缓存。
要快就调 `JOBS`（c6c 内部按模块 DAG 并行 + 内容寻址缓存），而不是让 make
并行目标。

三段并行分别在：

| 阶段 | 谁在并行 |
| --- | --- |
| `make debug` | `c6c build -j $(JOBS)`：按模块 DAG 并行编译 + 缓存（二次构建直接命中） |
| `make test` | `scripts/test_parallel.sh`：每模块一个 `c6c -test` 进程，`xargs -P $(JOBS)` |
| `make release` | `scripts/build_c99.sh`：①逐 TU 发射 C ②逐 `.c` 并行 `gcc -O2 -c` ③一次链接 |

`make test` 的逐模块并行是安全的：`c6c -test <file>` 是当编译器用，不读工程
清单、不拿工程锁。

实测（44 核，`JOBS=16`，M0 骨架 + 26 个模块）：

| 命令 | 耗时 | 说明 |
| --- | --- | --- |
| `make lint` | 0.10 s | 18 个 `.c6` |
| `make debug`（首编） | 0.23 s | 26 个模块，16 并发 |
| `make debug`（增量） | 0.04 s | `0 compiled, 26 cached`，跳过链接 |
| `make check` | 2.2 s | 前端检查 |
| `make test` | 4.1 s | 工程级 + 17 个模块并行（并行段 0.96 s） |
| `make release` | 3 min 13 s | 发射 0.6 s / `gcc -O2 -c` 191 s / 链接 0.15 s |
| `make link-audit` | 0.03 s | 两个产物都静态、无 NEEDED/INTERP |
| `make e2e` | 0.33 s | 13 项检查 |

release 慢在 `gcc -O2`：c6c 的 C 后端把整个程序（含它自带的 libc）发射成**一个**
13 MB / 62 万行的 C 文件，`-O0` 约 40 s，`-O2` 约 3 min 10 s —— 这一段只能整个
编，所以第二段的并行度在这里退化成 1；等 c6c 支持「CTU + 运行时分离」，同一段
并行代码不用改就能吃满核（脚本里的判据会自动选路）。

## 常用目标

| 目标 | 做什么 |
| --- | --- |
| `make debug` | `c6c build`，原生后端 `-g -O1`，产物 `build/airouter` |
| `make test` | `c6c test` + 每个 `src/air/*.c6` 单独 `-test` |
| `make check` | `c6c check`（只跑前端检查，不出码） |
| `make lint` | `scripts/lint.py`：文件 ≤1200 行 / 函数 ≤80 行 / 行宽 ≤88 / 无 tab / 无内联汇编 |
| `make release` | `scripts/build_c99.sh`：`--emit-c` → `gcc -O2 -static -pthread`，产物 `build/airouter-release` |
| `make release-native` | 对照组：`c6c build --release`（原生后端 + `-O2`，不是交付物） |
| `make link-audit` | 审计两个产物的静态性与 `NEEDED`/`INTERP` |
| `make e2e` | `tests/e2e.py`：起真进程打 HTTP，验 200/501/404 与干净退出 |
| `make package` | `c6c package`，按 `c6c.yaml` 的 `pkg_*` 出 tgz |
| `make install` | 先 `link-audit`，再 `c6c install`（装到 `pkg/` 暂存树，不碰 `/usr`） |
| `make env` / `list` / `doctor` | `c6c` 对应的诊断子命令 |
| `make run ARGS='--listen 127.0.0.1:8080'` | `c6c run` 起进程 |
| `make clean` | `c6c clean` + 删 `build/c99`、`pkg` |
| `make bench` | M10 才有；现在显式失败，避免误以为有性能门禁 |

## 为什么有两条构建路径

- **debug = c6c 原生后端**：c6c 自己发射 x86-64 机器码并静态链接自带运行时，
  秒级出包，带 DWARF，适合日常迭代。
- **release = c6c C99 后端 + gcc**：先 `c6c --emit-c` 得到可移植 C，再用
  `gcc -O2 -static -pthread` 链接。这条路的产物能被普通工具链审阅、复现、
  重新优化，交付用的静态 ELF 从这里出。
  `c6c build --release` 只是换优化参数、后端不变，所以它只当对照组。

`scripts/build_c99.sh` 会按「逐 TU `--emit-c` → 逐 TU `--emit-ctu` + 运行时锚点
→ 单 TU `--emit-c`」逐级降级，并把**实际选中**的配方和耗时打印出来。本项目
用了协程原语（`co` / `await c6_io` / `__c6_co_run`），它们只在运行时 TU 里有
声明，所以前两级会失败、最终走单 TU 合并（与 c6c 的 `firmware` / `merge_c6`
同款）；`make release` 的输出里能看到这条结论和每级耗时。

## 目录

```
c6c.yaml              c6c 工程清单：源文件、参数、打包（单一事实源）
VERSION               版本号（0.1.0）
errbase.def           模块错误号段（0x6100+，由脚本/评审钉住，防碰撞）
Makefile              薄封装：debug/test/release/link-audit/e2e/package/install
scripts/lint.py       硬指标检查
scripts/build_c99.sh  C99 后端的 release 配方（三级降级 + 静态性自检）
tests/e2e.py          M0 冒烟：起进程 → HTTP → 干净退出
bench/                基准（M10）
src/main.c6           入口：解析配置 → app_run
src/air/base.c6       Str/Buf 基础类型、角色、时钟、随机、错误域
src/air/util.c6       Buf、字符串、hex、JSON 转义、strmap、日志
src/air/cfg.c6        配置（env + argv）
src/air/store.c6      interface Store + FileStore
src/air/store_redis.c6 RedisStore（最小 RESP）
src/air/state.c6      不可变 State 快照 + 引用计数 + 查找
src/air/state_json.c6 State 编解码与校验
src/air/auth.c6       JWT、API key、口令摘要、鉴权与 RBAC
src/air/reg.c6        模型 → provider 绑定、选路与健康
src/air/http.c6       HTTP 报文解析与响应原语
src/air/timer.c6      定时器（配额滚动、缓存过期）
src/air/up.c6         上游连接、请求透传、响应读取
src/air/openai.c6     /v1/* 兼容层、SSE 转发、错误映射、计量
src/air/admin.c6      用户/密钥/供应商/模型/绑定的变更（唯一写 State 路径）
src/air/mcp.c6        MCP JSON-RPC 与工具表（/mcp、/admin/mcp）
src/air/cluster.c6    多 worker、心跳、指标、排空、监听
src/air/app.c6        组装根：连接循环 + 路由 switch
```

## 依赖

- `c6c` 0.6.7（`/home/winger/bin/c6c`）
- C6 标准库源码树（默认 `/home/winger/c6`；路径写在 `c6c.yaml` 的 `include` 和
  Makefile 的 `C6_ROOT` 里，`C6_ROOT=... make debug` 可覆盖脚本那侧）
- `gcc`（release 用）、`python3`（lint / e2e）
