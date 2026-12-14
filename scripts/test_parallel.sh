#!/usr/bin/env bash
# 并行跑每个模块的 `c6c -test <file>`：每个模块一个进程，输出按模块分组。
#
# 为什么能并行：逐模块 `c6c -I … -test <file>` 是**当编译器用**（不读工程
# 清单、不拿 c6c 的工程锁，`.c6c.lock` 只串行化同一清单目录的
# build/test/check），所以 N 个进程互不干扰；每个进程写自己的日志文件。
#
# 为什么要逐模块跑：单个 -test 进程只收集 512 个 test 块（含 import 进来的
# std 模块的 test），超了就悄悄丢弃后面的。逐模块跑能把大部分模块自己的
# test 都跑到；仍然撞上限的模块会显式打「撞到 512 上限」，不会假装通过。
#
# 用法：JOBS=16 bash scripts/test_parallel.sh    （或 make test，会传 JOBS）
set -u

cd "$(dirname "$0")/.." || exit 1

C6C=${C6C:-c6c}
C6_ROOT=${C6_ROOT:-/home/winger/c6}
NPROC=$(nproc 2>/dev/null || echo 4)
JOBS=${JOBS:-$NPROC}
[ "$JOBS" -gt 16 ] && JOBS=16
[ "$JOBS" -lt 1 ] && JOBS=1
OUTDIR=${OUTDIR:-build/test}

MODULES=$("$C6C" list 2>/dev/null | tail -n +2 | grep -E '^src/air/')
if [ -z "$MODULES" ]; then
    echo "test: c6c list 没有给出 src/air/*.c6" >&2
    exit 1
fi
N_MOD=$(printf '%s\n' "$MODULES" | wc -l | tr -d ' ')

rm -rf "$OUTDIR"
mkdir -p "$OUTDIR"

run_one() {
    local f=$1 n
    n=$(printf '%s' "$f" | tr '/.' '__')
    "$C6C" -I src -I "$C6_ROOT" -test "$f" >"$OUTDIR/$n.log" 2>&1
    local rc=$?
    if [ $rc -ne 0 ] || ! grep -q '0 failure(s)' "$OUTDIR/$n.log"; then
        echo "FAIL $f"
        return 1
    fi
    return 0
}
export -f run_one
export C6C C6_ROOT OUTDIR

printf 'test: %s 个模块，并行度 %s（nproc=%s，上限 16）\n' "$N_MOD" "$JOBS" "$NPROC"
START=$(date +%s%3N)
printf '%s\n' "$MODULES" | xargs -P "$JOBS" -I{} bash -c 'run_one "$1"' _ {}
RC=$?
END=$(date +%s%3N)

# 汇总：每个模块一行（模块名 + 收尾统计行）
N_FAIL=0
for f in $MODULES; do
    n=$(printf '%s' "$f" | tr '/.' '__')
    log="$OUTDIR/$n.log"
    if grep -q '0 failure(s)' "$log" 2>/dev/null; then
        printf 'PASS %-28s %s\n' "$f" "$(tail -1 "$log")"
    else
        N_FAIL=$((N_FAIL + 1))
        printf 'FAIL %-28s %s\n' "$f" "$(tail -1 "$log" 2>/dev/null)"
    fi
done
# 撞 512 上限的模块单独点名（这些模块自己的部分 test 没有执行）
CAP=$(grep -l -E '^512 test\(s\)' "$OUTDIR"/*.log 2>/dev/null || true)
if [ -n "$CAP" ]; then
    printf '注意：以下模块撞到单进程 512 块上限，本文件靠后的 test 没执行：\n'
    printf '%s\n' "$CAP" | sed "s|^$OUTDIR/||; s|\.log$||; s|^|  - |"
fi
printf 'test: %s 个模块，耗时 %d.%03ds，失败 %s 个（并发度 %s）\n' "$N_MOD" \
    $(( (END - START) / 1000 )) $(( (END - START) % 1000 )) "$N_FAIL" "$JOBS"
if [ $RC -ne 0 ] || [ "$N_FAIL" -ne 0 ]; then
    printf 'test: 有模块失败，下面是失败模块的日志尾部：\n'
    for f in $MODULES; do
        n=$(printf '%s' "$f" | tr '/.' '__')
        log="$OUTDIR/$n.log"
        grep -q '0 failure(s)' "$log" 2>/dev/null && continue
        printf '== %s\n' "$f"
        tail -15 "$log" 2>/dev/null | sed 's/^/  /'
    done
    exit 1
fi
