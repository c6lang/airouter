# airouter 构建入口：c6c 工程管理的薄封装。
#
# 实际编译工作全部交给 c6c（c6c.yaml 是源文件/参数/打包的单一事实源）和
# scripts/ 下的三个脚本。这里只做封装 + 组合，不手写编译规则。
#
# 并行度：JOBS 默认 min(nproc, 16)，可用 `JOBS=N make debug` 或 `make JOBS=N …`
# 覆盖；`make debug` 会把它传给 `c6c build -j N`。
# **不要用 `make -j` 跑多个构建目标**：c6c 的 `.c6c.lock` 只负责把同一清单
# 目录的 build/test/check 串起来，两个并行的 c6c build 会抢同一个 build/ 和
# 缓存。要并行就调 JOBS（c6c 内部按模块 DAG 并行），别让 make 并行目标。
#
# 两条 release 路径共用同一对工具链（c6c 0.7.x + v2 运行时），async 帧在
# native 与 C99 两个后端都已支持：
#   - `make release`（默认交付/性能门禁）：c6c native 后端 + -O2（静态 ELF）；
#   - `make release-c99`（备用/对照）：C99 后端经 gcc -O2 -static -pthread
#     编译（构建约 4 分钟、产物约 3.7 MB，native 约 2.7 MB）。
#   PATH 里的 c6c 0.6.7 + v1 运行时仍是错配，不许用来构建或跑性能数字。
#
# 常用：make debug / make toolchain / make test / make release / make link-audit
#       / make e2e / make release-c99（备用/对照）

C6_ROOT ?= /home/winger/c6
# 为什么钉死编译器：PATH 里常见的 c6c 0.6.7 只认 v1 运行时（发射
# __c6_co_publish）；本工程用的 v2 运行时只有 __c6_co_new2，配 0.6.7 会在
# 链接期报「未定义的符号」。所以优先用源码树里自举出来的 0.7.0，PATH 只兜底。
C6C ?= $(shell [ -x $(C6_ROOT)/c6c/build/c6c ] && echo $(C6_ROOT)/c6c/build/c6c || command -v c6c)
export C6C
# 为什么钉死运行时：编译器 + rt.c6 是**一对**。v1 的协程是「每个挂起协程一条
# OS 线程」（实测 64 连接 69 线程、c=256 塌到 1k rps），v2 才是单线程 epoll
# 状态机。不显式 export 的话，c6c 会按自己的安装布局去找，很容易静默拿到 v1。
C6C_RT ?= $(C6_ROOT)/c6c/lib/rt.c6
export C6C_RT
PYTHON ?= python3

NPROC := $(shell nproc 2>/dev/null || echo 4)
JOBS ?= $(shell n=$$(nproc 2>/dev/null || echo 4); \
	if [ "$$n" -gt 16 ]; then echo 16; else echo "$$n"; fi)

OUT := build/airouter
REL := build/airouter-release

# 模块列表也来自 c6c.yaml（c6c list 去掉表头），避免和清单漂移。
MODULES := $(shell $(C6C) list 2>/dev/null | tail -n +2 | grep '^src/air/')

.PHONY: all debug release-native toolchain toolchain-c99 check lint test \
        test-debug release release-c99 link-audit e2e bench package install \
        env doctor list clean run help web-assets web-assets-check

all: debug

## toolchain：判定「编译器 + 运行时」是否成对，错配直接失败（AGENTS §6.2）
## 为什么单独成目标：错配是链接期才炸（未定义的符号），而且只有真跑协程的
## TU 才炸；桩程序会链接成功。把判定放在 debug/test/release 的前置里，
## 下一个人就不会静默拿到 v1 运行时。
toolchain:
	@bash scripts/toolchain_check.sh

## toolchain-c99：单独判定 C99 后端路径（与 toolchain 同一对 0.7.x + v2；
## 也接受 0.6.x + v1，但那只是旧对照，不作门禁）。不并进 toolchain，免得
## 现有 `make toolchain` 的收尾行 `TOOLCHAIN: ok ...` 被第二条检查盖掉。
toolchain-c99:
	@bash scripts/toolchain_check.sh --c99 "$(C6C)"

## web-assets：把 web/ 下的前端资源 gzip+base64 生成到 src/air/web_asset_*.c6
## 与 src/air/web_assets.c6（生成物入库，二进制单文件分发不依赖 web/）。
web-assets:
	$(PYTHON) scripts/gen_web_assets.py

## web-assets-check：只校验生成物与 web/ 是否一致，不写文件（test 门禁用）
web-assets-check:
	$(PYTHON) scripts/gen_web_assets.py --check

## debug：c6c 原生后端并行编译（-j $(JOBS)），产出 build/airouter
debug: toolchain web-assets
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) build -j $(JOBS)

## release-native：与 release 等价（保留旧名字，原生后端 + -O2）
release-native: release

## check：只做前端检查（不出码）
check:
	$(C6C) check

## lint：AGENTS §1 的硬指标（行数/函数长度/行宽/tab/内联汇编）
lint:
	$(PYTHON) scripts/lint.py

## test：先跑工程级 c6c test，再按模块并行 -test（xargs -P $(JOBS)）
## 逐模块跑是因为单个 -test 进程有 512 个 test 块上限（含 import 进来的
## std 模块），超过就悄悄丢弃后面的；逐模块是「当编译器用」，不拿工程锁，
## 所以可以安全并行。撞上限的模块会被脚本显式点名。
test: toolchain lint web-assets-check
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) test
	@JOBS=$(JOBS) bash scripts/test_parallel.sh

## test-debug 与 test 等价（保留名字给习惯 `make test-debug` 的人）
test-debug: test

## release：native 后端 + release_flags(-O2) → 静态 ELF（build/airouter-release）
## 默认交付与性能门禁走这条（构建快、产物约 2.7 MB）。
## c6c 工程的产物固定写 build/airouter，这里再拷一份到 build/airouter-release
## （link-audit 要两个文件都在；debug 下次会按 profile=dev 指纹重编）。
release: toolchain web-assets
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) build --release -j $(JOBS)
	@cp -f $(OUT) $(REL) && echo "release 产物：$(REL)"

## release-c99：C99 后端经 gcc 编译 → 静态 ELF（build/airouter-release）。
## 与 release 同一对工具链（0.7.x + v2）；构建慢（约 4 分钟）、产物约 3.7 MB，
## 作 native 之外的备用/对照路径，默认交付仍是 make release。
## 注意：它和 release 都写 $(REL)，后跑的会覆盖先跑的；link-audit 还要求
## $(OUT) 存在，要审计两个产物请先 make debug/release → link-audit → 再换路径。
release-c99: toolchain toolchain-c99
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	@JOBS=$(JOBS) C6C="$(C6C)" C6C_RT="$(C6C_RT)" \
		bash scripts/build_c99.sh -j $(JOBS)

## link-audit：两个产物都必须静态、都没有 NEEDED/INTERP
link-audit:
	@set -e; for f in $(OUT) $(REL); do \
		if [ ! -f "$$f" ]; then \
			echo "link-audit: 缺少 $$f（先 make debug / make release）"; \
			exit 1; \
		fi; \
		echo "== $$f"; \
		file "$$f" | sed 's/^/   /'; \
		if ! file "$$f" | grep -q 'statically linked'; then \
			echo "   FAIL: 不是静态链接"; \
			exit 1; \
		fi; \
		if readelf -dW "$$f" 2>/dev/null | grep -q NEEDED; then \
			echo "   FAIL: 有 NEEDED（动态依赖）"; \
			exit 1; \
		fi; \
		if readelf -lW "$$f" 2>/dev/null | grep -q INTERP; then \
			echo "   FAIL: 有 INTERP（动态装载器）"; \
			exit 1; \
		fi; \
		printf '   体积 %s 字节，无 NEEDED / 无 INTERP\n' "$$(wc -c <"$$f")"; \
	done

## e2e：起进程 → /healthz 200 → /v1/* 501 → 干净退出
e2e: debug
	$(PYTHON) tests/e2e.py --bin $(OUT)

## bench：走 bench/run_bench.sh 真实基准；默认 --spawn-fake --direct-only 自测直连，
## 传 BENCH_TARGET（网关侧先起 airouter）后做 ratio>=0.95 的真实 RTT 门禁。
## 常用覆盖：BENCH_DIRECT/BENCH_TARGET/BENCH_KEY/BENCH_C/BENCH_DURATION/BENCH_ROUNDS/
## BENCH_SPAWN_FAKE/BENCH_SPAWN_WORKERS/BENCH_SPAWN_LATENCY_MS/BENCH_SPAWN_PORT。
BENCH_DIRECT ?=
BENCH_TARGET ?=
BENCH_KEY ?=
BENCH_C ?= 64
BENCH_DURATION ?= 3s
BENCH_ROUNDS ?= 3
BENCH_SPAWN_FAKE ?=
BENCH_SPAWN_PORT ?= 8899
BENCH_SPAWN_WORKERS ?= 1
BENCH_SPAWN_LATENCY_MS ?= 0
BENCH_NO_HEALTHZ ?=
bench: toolchain
	@set -eu; \
	args=""; \
	need_fake=0; \
	if [ -n "$(BENCH_SPAWN_FAKE)" ]; then need_fake=1; fi; \
	if [ -z "$(BENCH_DIRECT)" ] && [ -z "$(BENCH_TARGET)" ]; then need_fake=1; fi; \
	if [ "$$need_fake" -eq 1 ]; then \
		if [ ! -x build/fake_upstream ]; then \
			echo "bench: 编译 build/fake_upstream（c6c）"; \
			mkdir -p build; \
			$(C6C) -o build/fake_upstream bench/fake_upstream.c6; \
		fi; \
		args="$$args --spawn-fake=$$(pwd)/build/fake_upstream"; \
		args="$$args --spawn-port $(BENCH_SPAWN_PORT)"; \
		args="$$args --spawn-workers $(BENCH_SPAWN_WORKERS)"; \
		args="$$args --spawn-latency-ms $(BENCH_SPAWN_LATENCY_MS)"; \
	fi; \
	if [ -n "$(BENCH_DIRECT)" ]; then args="$$args --direct $(BENCH_DIRECT)"; fi; \
	if [ -n "$(BENCH_TARGET)" ]; then \
		args="$$args --target $(BENCH_TARGET)"; \
		if [ -n "$(BENCH_KEY)" ]; then args="$$args --key $(BENCH_KEY)"; fi; \
		if [ -n "$(BENCH_NO_HEALTHZ)" ]; then args="$$args --no-healthz"; fi; \
	else \
		args="$$args --direct-only"; \
	fi; \
	args="$$args --c $(BENCH_C) --duration $(BENCH_DURATION) --rounds $(BENCH_ROUNDS)"; \
	echo "bench: bench/run_bench.sh$$args"; \
	bash bench/run_bench.sh $$args

## package：按 c6c.yaml 的 pkg_* 打 tgz（destdir=pkg, prefix=/usr）
package:
	$(C6C) package

## install：先过 link-audit，再交给 c6c install（装到 pkg/ 暂存树，不碰 /usr）
install: link-audit
	$(C6C) install

env:
	$(C6C) env

doctor:
	$(C6C) doctor

list:
	$(C6C) list

clean:
	$(C6C) clean
	rm -rf build/c99 build/test pkg

## run：ARGS 原样传给程序，例如 make run ARGS='--listen 127.0.0.1:8080'
run:
	$(C6C) run $(ARGS)

help:
	@grep -E '^## ' $(MAKEFILE_LIST) | sed 's/^## //'
