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
# 为什么 release 不走 `c6c build --release`：
#   那条路只是把 dev_flags 换成 release_flags（-O2），后端仍然是 c6c 的
#   **x86 原生后端**（c6c 自己发射机器码、自带运行时）。本项目的 release
#   定义是「C99 后端 + gcc -static → 静态 ELF」：先 --emit-c 得到可移植的
#   C 中间产物，再用标准 gcc 编译链接，便于审阅和用普通工具链复现。所以
#   release 走 scripts/build_c99.sh；`c6c build --release` 只当对照组
#   （make release-native）。
#
# 常用：make debug / make test / make release / make link-audit / make e2e

C6_ROOT ?= /home/winger/c6
C6C ?= c6c
PYTHON ?= python3

NPROC := $(shell nproc 2>/dev/null || echo 4)
JOBS ?= $(shell n=$$(nproc 2>/dev/null || echo 4); \
	if [ "$$n" -gt 16 ]; then echo 16; else echo "$$n"; fi)

OUT := build/airouter
REL := build/airouter-release

# 模块列表也来自 c6c.yaml（c6c list 去掉表头），避免和清单漂移。
MODULES := $(shell $(C6C) list 2>/dev/null | tail -n +2 | grep '^src/air/')

.PHONY: all debug release-native check lint test test-debug release link-audit \
        e2e bench package install env doctor list clean run help

all: debug

## debug：c6c 原生后端并行编译（-j $(JOBS)），产出 build/airouter
debug:
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) build -j $(JOBS)

## release-native：对照用。原生后端 + release_flags(-O2)，不是交付物。
release-native:
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) build --release -j $(JOBS)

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
test: lint
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	$(C6C) test
	@JOBS=$(JOBS) bash scripts/test_parallel.sh

## test-debug 与 test 等价（保留名字给习惯 `make test-debug` 的人）
test-debug: test

## release：C99 后端 + 并行 gcc -O2 -c + 一次链接 → build/airouter-release
release:
	@echo "并行度 JOBS=$(JOBS)（nproc=$(NPROC)，上限 16）"
	@JOBS=$(JOBS) bash scripts/build_c99.sh -j $(JOBS)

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
