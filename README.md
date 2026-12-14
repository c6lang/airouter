# airouter

OpenAI 兼容的推理网关，C6 编写，单文件静态 ELF 交付。

对外暴露 `/v1/chat/completions`、`/v1/responses`、`/v1/models`，把请求按模型
路由到多个上游 provider（OpenAI 兼容协议），管住鉴权、配额、限流、计量与
管理面（MCP；内置 Web 控制台是 MCP 与数据面的浏览器客户端）。设计与边界见
[docs/DESIGN.md](docs/DESIGN.md)，编码规范见 [AGENTS.md](AGENTS.md)，数据面
API 见 [docs/API.md](docs/API.md)，Web 控制台见 [docs/WEB.md](docs/WEB.md)，
基准口径与实测数字见 [docs/BENCH.md](docs/BENCH.md)。

**当前状态（M10c + Web 控制台增量）**：数据面与管理面均已落地，可跑真实流量：

- `/v1/chat/completions`（非流式 + SSE 逐块透传）、`/v1/responses`、
  `/v1/models`；按 `priority`/`weight` 选路、失败换 provider 重试、健康/熔断、
  上游 keep-alive 池（每 worker 线程独立池）、`TCP_NODELAY`；
- 鉴权：JWT 登录（`/auth/login`）+ API key（`sk-air-<32hex>`，scope 限制）、
  超管/管理员/用户 RBAC；API key 只存 SHA-256 摘要；
- MCP 控制面（`/admin/mcp`，工具面固定 4 个元工具 `api.version` /
  `api.list` / `api.describe` / `api.call`）：用户、key、provider、model、
  binding、limits、audit、cluster 节点等操作；普通用户另有 `/mcp` 可见面；
- **内置 Web 控制台**：浏览器打开 `http://<listen>/ui/`（或根路径 `/`），用
  管理员/普通用户邮箱口令登录；覆盖登录、总览、Playground（chat / responses /
  流式）、模型、Key、用量、管理（用户 / Key / 供应商 / 模型与绑定 / 限额 /
  审计 / 观测）、MCP 操作浏览器与运维页；科技风深色主题；不依赖 CDN，
  Bootstrap 5.3.3 与前端资源内嵌在单二进制里（见 [docs/WEB.md](docs/WEB.md)）；
- 运维：`/healthz`、`/readyz`（排空 503）、`/version`、Prometheus `/metrics`；
- 多 worker（最多 16，每 worker 独立 per-thread 调度器 + `SO_REUSEPORT`）、
  优雅排空（SIGTERM → readyz 503 → 在飞完成/grace 退出）、心跳与节点视图、
  file/Redis 共享 Store、State 快照热重载、月度成本配额近似；
- 上游 TLS 1.3（ChaCha20-Poly1305）+ 可选 `pin_sha256`（签名验证限制见
  DESIGN §13）；测试：模块单测（`make test`）+ 21 项端到端 e2e（`make e2e`，
  含 Web 控制台 `web-ui` / `web-ui-browser` 用例）。

## 快速开始

```sh
export C6C=/home/winger/c6/c6c/build/c6c
export C6C_RT=/home/winger/c6/c6c/lib/rt.c6
make toolchain                     # 必须打印 TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)
make debug                         # c6c build → build/airouter（原生后端，静态 ELF）
make release                       # native + -O2 → build/airouter-release（默认交付）
make test                          # lint + 逐模块 -test（并行）+ web-assets-check
make e2e                           # 真进程端到端 21 项（含 web-ui / web-ui-browser）
make web-assets                    # 改 web/ 后重新生成内嵌资源（生成物已提交）
make web-assets-check              # 只校验生成物与 web/ 一致，不写文件
make release-c99                   # C99 后端 + gcc -static（备用/对照）
make link-audit                    # 两个产物都必须静态、无 NEEDED / 无 INTERP
```

`make debug` / `make release` 会自动生成/校验内嵌 Web 资源（`web/` → 生成物），
`make test` 会先跑 `make web-assets-check`；正常构建无需手工执行
`make web-assets`，只有修改前端源文件后才需要重新生成并提交生成物。

跑一次真实 chat（假上游 → 网关 → MCP 配 provider/model/bind/user/key/limits →
`curl` 得 200）：

```sh
$C6C -o build/fake_upstream bench/fake_upstream.c6
mkdir -p /tmp/airouter-demo
./build/fake_upstream --listen 127.0.0.1:8899 --workers 1 &
./build/airouter-release --listen 127.0.0.1:8080 --store file \
    --dir /tmp/airouter-demo --node-id demo --workers 4 \
    --admin-email admin@local --admin-password 'ChangeMe-Admin-123' &
sleep 0.5

TOKEN=$(curl -sS -X POST http://127.0.0.1:8080/auth/login \
    -H 'content-type: application/json' \
    -d '{"email":"admin@local","password":"ChangeMe-Admin-123"}' \
    | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')

mcp() {
    curl -sS -X POST http://127.0.0.1:8080/admin/mcp \
        -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
        -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"api.call\",\"arguments\":{\"op\":\"$1\",\"args\":$2}}}"
}

mcp admin.provider.upsert '{"id":"local","base_url":"http://127.0.0.1:8899","api_key":"sk-upstream-demo","timeout_ms":30000,"first_byte_ms":30000,"max_conns":256}' >/dev/null
mcp admin.model.upsert '{"name":"gpt-4o-mini","upstream":"gpt-4o-mini"}' >/dev/null
mcp admin.bind '{"model":"gpt-4o-mini","provider":"local","weight":100,"priority":0}' >/dev/null
mcp admin.user.create '{"email":"bench@local","password":"Bench-User-Pass-42","role":"user","name":"Bench User"}' >/dev/null
mcp admin.limits.set '{"per_user_rps":100000,"global_rps":1000000,"per_user_inflight":4096}' >/dev/null
KEY=$(mcp admin.key.create '{"email":"bench@local","name":"demo"}' \
    | python3 -c 'import sys,json; d=json.load(sys.stdin); t=d["result"]["content"][0]["text"]; print(json.loads(t)["result"]["secret"])')

curl -sS -i -X POST http://127.0.0.1:8080/v1/chat/completions \
    -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
    -d @bench/body.json
# → HTTP/1.1 200 OK，body 里 content:"pong"（假上游预生成响应）
```

说明：网关默认 `limits.per_user_rps=20`、`per_user_inflight=64`，正常单次
`curl` 不需要调高；上面调高是为了接下来跑基准不被 429 干扰。`--store file`
的 `--dir` 里会落 `state.json`、`nodes/`、`usage/`；示例凭据仅用于本机演示。

## Web 控制台

浏览器打开 `http://<listen>/ui/`（或根路径 `/`），用管理员/普通用户邮箱与
口令登录（`/auth/login`）。控制台是现有 MCP（`/mcp`、`/admin/mcp`）与数据面
的浏览器客户端，**不新增 REST 管理端点**；覆盖登录、总览、Playground
（chat / responses / 流式）、模型、Key、用量、管理（用户、Key、供应商、模型与
绑定、限额、审计、观测）、MCP 操作浏览器与运维页（healthz / readyz / version /
metrics）。科技风深色主题，Bootstrap 5.3.3 与全部前端资源内嵌在单二进制里，
不依赖 CDN；后端暂未实现的操作在 UI 中显式显示未实现提示（`UNSUP`），不伪造
数据。设计、前端契约与验收见 [docs/WEB.md](docs/WEB.md)。

## 性能口径与实测（44 核，native release）

完整表格、profile、优化 A/B 与复现命令见 [docs/BENCH.md](docs/BENCH.md)。

- **loopback CPU 参考（informational，不是门禁）**：`fake_upstream` 直连 vs
  `airouter` 代理、同 worker 数、`hey -z 3s`、c=8/32/64/128/256，全部 200。
  1v1 直连 81.9k rps（c=64）→ 代理 6.3k（ratio 0.077）；4v4 直连 193.3k →
  代理 28.4k（ratio 0.147）。瓶颈是网关 CPU（协程调度/JSON 解析/鉴权/
  头部处理/系统调用），ratio 远低于 0.95，只作开销参考。
- **真实 RTT 门禁（gate，目标 ratio ≥ 0.95）**：`fake_upstream --latency-ms
  {5,10} --workers 4 --reuseport` vs `airouter --workers 4`，c=64/128/256，
  3 轮中位数、全部 200。6 组 ratio **0.9986–1.0064**（全部 PASS）：L=5ms
  直连/代理吞吐约 771–777 rps，L=10ms 约 386–393 rps；代理 threads=7（4
  worker + 3 后台线程），RSS 约 11–30 MiB（随连接数增长）。上游延迟主导时
  网关开销可忽略，生产 RTT 口径满足 ≥95%。
- 默认 `make bench` 在没有 `BENCH_TARGET` 时会 `--spawn-fake --direct-only`
  自测直连并打印真实 rps；给 `BENCH_TARGET`（先按上面起好网关并配置 key、
  调高 limits）则做 ratio ≥ 0.95 门禁。可覆盖 `BENCH_DIRECT` / `BENCH_KEY`
  / `BENCH_C` / `BENCH_ROUNDS` / `BENCH_DURATION` / `BENCH_SPAWN_LATENCY_MS`
  等变量。

## 并行构建

并行度统一走 `JOBS`，默认 `min(nproc, 16)`，可以 `JOBS=N make debug`（或
`make JOBS=N debug`）覆盖；`make debug` / `make release` 会把它传给
`c6c build -j N`，`make release-c99` / `make test` 会把它传给脚本里的
`xargs -P`。

**不要用 `make -j` 并行多个目标**：`c6c` 的 `.c6c.lock` 只把同一清单目录的
`build`/`test`/`check` 串起来，两个 c6c build 并行会抢同一个 `build/` 与缓存。
要快就调 `JOBS`（c6c 内部按模块 DAG 并行 + 内容寻址缓存），而不是让 make
并行目标。

三段并行分别在：

| 阶段 | 谁在并行 |
| --- | --- |
| `make debug` | `c6c build -j $(JOBS)`：按模块 DAG 并行编译 + 缓存（二次构建直接命中） |
| `make test` | `scripts/test_parallel.sh`：每模块一个 `c6c -test` 进程，`xargs -P $(JOBS)` |
| `make release` | `c6c build --release -j $(JOBS)`：native 后端 + `-O2` |
| `make release-c99` | `scripts/build_c99.sh`：①逐 TU 发射 C ②逐 `.c` 并行 `gcc -O2 -c` ③一次链接 |

`make test` 的逐模块并行是安全的：`c6c -test <file>` 是当编译器用，不读工程
清单、不拿工程锁。

实测（44 核，`JOBS=16`，当前 28 个模块 + main）：

| 命令 | 耗时 | 说明 |
| --- | --- | --- |
| `make toolchain` | < 0.1 s | `TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)` |
| `make lint` | 0.1 s | 29 个 `.c6` 文件硬指标全过 |
| `make debug`（清缓存首编） | 约 0.5 s | 53 个模块（含 std），16 并发 |
| `make check` | 约 2 s | 前端检查 |
| `make test` / `scripts/test_parallel.sh` | 约 5.9 s（并行段） | 28 个模块，0 失败（工程级 385 test） |
| `make release` | 约 0.5 s（缓存热） | native 静态 ELF，**5,724,896 字节**（含内嵌 Web 资源） |
| `make release-c99` | 约 454 s | C99 单 TU 退路 `gcc -O2 -c`，**5,512,664 字节**（Web 控制台合入前基线，未重跑） |
| `make e2e` | 约 2 s | `tests/e2e.py` **21 项**（含 `web-ui` / `web-ui-browser`），0 失败 |
| `make link-audit` | 0.03 s | 两个产物都静态、无 NEEDED/INTERP |

注：Web 控制台合入后新增 `air.web` / `air.web_assets` 与 5 个生成资源模块
（`web_asset_{boot,core,views1,views2,views3}`，共 17 个内嵌资源），native
release 体积由 5,363,848 增至 5,724,896 字节；C99 备用路径数字未重跑，仍为
合入前基线。

C99 路径慢在 `gcc -O2`：c6c 的 C 后端把整个程序（含它自带的 libc）发射成**一个**
大 C 文件，这一段只能整个编，所以第二段的并行度在这里退化成 1（单 TU 退路）。
相同工具链（0.7.0 + v2）下 native release 产物 **5,724,896 字节**（Web 控制台
合入前为 5,363,848 字节），C99 release 产物 **5,512,664 字节**；默认交付与
性能门禁仍走 native。

## 常用目标

| 目标 | 做什么 |
| --- | --- |
| `make debug` | `c6c build`，原生后端 `-g -O1`，产物 `build/airouter`（自动生成/校验内嵌 Web 资源） |
| `make test` | `c6c test` + 每个 `src/air/*.c6` 单独 `-test`（先 `web-assets-check` 校验内嵌资源一致） |
| `make check` | `c6c check`（只跑前端检查，不出码） |
| `make lint` | `scripts/lint.py`：文件 ≤1200 行 / 函数 ≤80 行 / 行宽 ≤88 / 无 tab / 无内联汇编 |
| `make web-assets` | `scripts/gen_web_assets.py`：从 `web/` 生成内嵌资源 C6 模块（`src/air/web_assets.c6`、`src/air/web_asset_*.c6`）；改前端后执行 |
| `make web-assets-check` | 只校验生成物与 `web/` 源文件一致（`make test` 前置），不写文件 |
| `make release` | `c6c build --release`：native 后端 + `-O2`，默认交付，产物 `build/airouter-release`（自动生成/校验内嵌 Web 资源） |
| `make release-c99` | `scripts/build_c99.sh`：C99 后端 `--emit-c` → `gcc -O2 -static -pthread`，备用/对照，写同一个 `build/airouter-release` |
| `make release-native` | 与 `make release` 等价（保留旧名字） |
| `make link-audit` | 审计两个产物的静态性与 `NEEDED`/`INTERP` |
| `make e2e` | `tests/e2e.py`：起真进程 + 假上游打 HTTP，21 项（版本/探针/登录/MCP/chat/流式/故障转移/负例/双节点/Web UI 静态与浏览器 DOM） |
| `make bench` | `bench/run_bench.sh`：默认 `--spawn-fake --direct-only` 自测直连真实输出；给 `BENCH_TARGET` 做真实 RTT ratio≥0.95 门禁（可覆盖 `BENCH_DIRECT`/`BENCH_KEY`/`BENCH_C`/`BENCH_ROUNDS` 等） |
| `make package` | `c6c package`，按 `c6c.yaml` 的 `pkg_*` 出 tgz |
| `make install` | 先 `link-audit`，再 `c6c install`（装到 `pkg/` 暂存树，不碰 `/usr`） |
| `make env` / `list` / `doctor` | `c6c` 对应的诊断子命令 |
| `make run ARGS='--listen 127.0.0.1:8080'` | `c6c run` 起进程 |
| `make clean` | `c6c clean` + 删 `build/c99`、`pkg` |

## 为什么有两条构建路径

两条 release 路径共用同一对工具链（c6c 0.7.0 + v2 **per-thread** 运行时），
async 帧在两个后端都支持：

- **native（默认）= `make debug` / `make release`**：c6c 自己发射 x86-64 机器码
  并静态链接自带运行时；debug 带 DWARF 适合日常迭代，release 加 `-O2`、产物
  约 5.72 MB（含内嵌 Web 控制台资源），是交付与性能门禁的路径。
- **C99（备用/对照）= `make release-c99`**：先 `c6c --emit-c` 得到可移植 C，再用
  `gcc -O2 -static -pthread` 链接；产物能被普通工具链审阅、复现、重新优化，
  但构建约 454 s、产物约 5.51 MB。两者都写 `build/airouter-release`，
  后跑的覆盖先跑的；要审计/对比就分别跑完再 `make link-audit`。

`scripts/build_c99.sh` 会按「逐 TU `--emit-c` → 逐 TU `--emit-ctu` + 运行时锚点
→ 单 TU `--emit-c`」逐级降级，并把**实际选中**的配方和耗时打印出来。本项目
用了协程原语（`co` / `await c6_io` / `__c6_co_run`），它们只在运行时 TU 里有
声明，所以前两级会失败、最终走单 TU 合并（与 c6c 的 `firmware` / `merge_c6`
同款）；`make release-c99` 的输出里能看到这条结论和每级耗时。

## 目录

```
c6c.yaml              c6c 工程清单：源文件、参数、打包（单一事实源）
VERSION               版本号（0.1.0）
errbase.def           模块错误号段（0x6100+，由脚本/评审钉住，防碰撞）
Makefile              薄封装：debug/test/release/web-assets/link-audit/e2e/bench/package/install
web/                  Web 控制台前端源文件：index.html、css/、js/、vendor/（Bootstrap 5.3.3）
scripts/lint.py       硬指标检查
scripts/gen_web_assets.py  web/ → src/air/web_asset_*.c6 / web_assets.c6 生成器（gzip+base64，--check）
scripts/build_c99.sh  C99 后端的 release-c99 配方（三级降级 + 静态性自检）
tests/e2e.py          端到端 21 项（含 web-ui / web-ui-browser）：起进程 + 假上游 → HTTP → 干净退出
tests/fake_upstream.py 正确性/故障注入假上游（与 bench 吞吐靶子分开）
bench/fake_upstream.c6 吞吐靶子（keep-alive + 预生成响应，支持 --latency-ms）
bench/run_bench.sh    基准 runner（direct/proxy、ratio 门禁、非 200 拒绝）
bench/body.json       压测统一请求体
docs/BENCH.md         基准口径、实测表、profile 与 A/B
docs/DESIGN.md        架构/协议/集群/性能/限制
docs/API.md           数据面 OpenAI 兼容 API、运维端点与 Web 静态资源
docs/MCP.md           MCP 元工具与管理操作
docs/WEB.md           Web 控制台设计、前端契约与验收
docs/DEPLOY.md        部署与排障
src/main.c6           入口：解析配置 → app_run
src/air/base.c6       Str/Buf 基础类型、角色、时钟、随机、错误域
src/air/util.c6       Buf、字符串、hex、JSON 转义、strmap、日志
src/air/cfg.c6        配置（env + argv）
src/air/store.c6      interface Store + FileStore
src/air/store_redis.c6 RedisStore（最小 RESP）
src/air/state.c6      不可变 State 快照 + 引用计数 + 查找
src/air/state_json.c6 State 编解码与校验
src/air/auth.c6       JWT、API key、口令摘要、鉴权与 RBAC
src/air/reg.c6        模型 → provider 绑定、选路与健康/熔断
src/air/http.c6       HTTP 报文解析与响应原语（固定小响应内联写）
src/air/timer.c6      定时器（配额滚动、缓存过期）
src/air/up.c6         上游连接池、请求透传、响应读取
src/air/up_http.c6    上游 HTTP 帧/tail 复用
src/air/tlsa.c6       上游 TLS 1.3 客户端（ChaCha20-Poly1305）
src/air/tlsa_rec.c6   上游 TLS 握手/记录层
src/air/openai.c6     /v1/* 兼容层、SSE 转发、错误映射、计量
src/air/admin.c6      用户/密钥/供应商/模型/绑定的变更（唯一写 State 路径）
src/air/opreg.c6      管理操作注册表与 schema（工具面单一事实源）
src/air/mcp.c6        MCP JSON-RPC 与元工具（/mcp、/admin/mcp）
src/air/cluster.c6    多 worker、心跳、指标、排空、监听
src/air/web.c6        Web 控制台静态资源路由（/、/ui/*）与启动期解压
src/air/web_assets.c6 生成物：内嵌资源表与解压加载器（勿手改）
src/air/web_asset_*.c6 生成物：boot/core/views1-3 五组压缩资源数据（勿手改）
src/air/app.c6        组装根：连接循环 + 路由 switch
```

`src/air/web_assets.c6` 与 `src/air/web_asset_*.c6` 是生成物，**勿手改**；
修改 `web/` 后运行 `make web-assets` 重新生成并提交（`make web-assets-check`
只校验不写文件）。

## 依赖

- `c6c` 0.7.x（源码树 `/home/winger/c6/c6c/build/c6c`）+ v2 运行时
  `c6c/lib/rt.c6`（**per-thread runtime**，与 `C6C` 配对；切换编译器或
  `rt.c6` 后模块缓存按键哈希自动失效重编）；PATH 里的 0.6.7 配的是 v1 运行时，
  不许用来构建
- C6 标准库源码树（默认 `/home/winger/c6`；路径写在 `c6c.yaml` 的 `include` 和
  Makefile 的 `C6_ROOT` 里，`C6_ROOT=... make debug` 可覆盖脚本那侧）
- `gcc`（C99 对照 / 静态链接）、`python3`（lint / e2e）、`curl`
- `hey`（`make bench` / `bench/run_bench.sh`；没有会 SKIP，不拦 CI）
