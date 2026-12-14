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
# 为什么 release 走 native 后端（`c6c build --release`，-O2）：
#   c6c 0.7.0 的 C99 后端**未实现 async 帧**（parse_toplevel 直接报错），
#   所以「0.7.0 + v2 运行时」这条线只能走 native；0.6.7 的 C99 后端虽能发射，
#   但只配 v1 运行时（每协程一条 OS 线程），高并发下吞吐塌方。因此交付与
#   性能门禁的 release 都用 native 0.7.0 + -O2（静态 ELF 不变）。
#   原来的 C99 路径保留为 `make release-c99`，**只作对照**，不作门禁。
#
# 常用：make debug / make toolchain / make test / make release / make link-audit
#       / make e2e / make release-c99（对照）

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
# release-c99（只作对照）专用：C99 后端要 0.6.x 才能发射 async，而 0.6.7
# 在 PATH 里（配 v1 运行时）。故意不叫 C6C、也不 export，免得主线拿到 0.6.7。
C6C_C99 ?= $(shell command -v c6c)
PYTHON ?= python3

NPROC := $(shell nproc 2>/dev/null || echo 4)
JOBS ?= $(shell n=$$(nproc 2>/dev/null || echo 4); \
	if [ "$$n" -gt 16 ]; then echo 16; else echo "$$n"; fi)

OUT := build/airouter
REL := build/airouter-release

# 模块列表也来自 c6c.yaml（c6c list 去掉表头），避免和清单漂移。
MODULES := $(shell $(C6C) list 2>/dev/null | tail -n +2 | grep '^src/air/')

.PHONY: all debug release-native toolchain check lint test test-debug release \
        release-c99 link-audit e2e bench package install env doctor list clean \
        run help

all: debug

## toolchain：判定「编译器 + 运行时」是否成对，错配直接失败（AGENTS §6.2）
## 为什么单独成目标：错配是链接期才炸（未定义的符号），而且只有真跑协程的
## TU 才炸；桩程序会链接成功。把判定放在 debug/test/release 的前置里，
## 下一个人就不会静默拿到 v1 运行时。
toolchain:
	@bash scripts/toolchain_check.sh

## debug：c6c 原生后端并行编译（-j $(JOBS)），产出 build/airouter
debug: toolchain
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
test: toolchain lint
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) test
	@JOBS=$(JOBS) bash scripts/test_parallel.sh

## test-debug 与 test 等价（保留名字给习惯 `make test-debug` 的人）
test-debug: test

## release：native 后端 + release_flags(-O2) → 静态 ELF（build/airouter-release）
## 为什么不是 C99：0.7.0 的 C99 后端未实现 async 帧；0.6.7 的 C99 能发射但
## 配 v1 运行时（每协程一线程，高并发塌方）。所以交付 release 必须 native。
## c6c 工程的产物固定写 build/airouter，这里再拷一份到 build/airouter-release
## （link-audit 要两个文件都在；debug 下次会按 profile=dev 指纹重编）。
release: toolchain
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) build --release -j $(JOBS)
	@cp -f $(OUT) $(REL) && echo "release 产物：$(REL)"

## release-c99：**只作对照**，不作性能门禁/交付。
## 0.7.0 的 C99 后端不支持 async（直接拒绝发射）；0.6.7 能发射但运行时是 v1
## （每协程一条 OS 线程，c=256 吞吐塌方）。它用 C6C_C99（默认 PATH 的 0.6.7）
## + 该编译器自带的 v1 运行时；C6C_RT 显式清空，避免继承主线的 v2（会错配）。
release-c99:
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	@JOBS=$(JOBS) C6C="$(C6C_C99)" C6C_RT= \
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

## bench：M10 才有基准，现在显式失败，别让 CI 误以为有性能门禁
bench:
	@echo "bench: M0 没有基准（M10 才做，见 TODO.md）；先 make e2e"
	@exit 1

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
