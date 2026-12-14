#!/usr/bin/env bash
# release-c99 对照构建（**只作对照，不作交付/性能门禁**）：
# c6c 的 **C99 后端** 出 C，再并行 gcc -O2 -c 成 .o，最后链接一次。
#
# 为什么只作对照：0.7.0（配 v2 运行时）的 C99 后端**未实现 async 帧**，直接
# 拒绝发射；0.6.7 的 C99 后端能发射，但只配 v1 运行时（每挂起协程一条 OS
# 线程），高并发下吞吐塌方。所以正式 release 走 `make release`（native -O2），
# 这里保留来做「C99 发射出来的 C 长什么样 / gcc 能否编过」的对照。
#
# 三段结构（每段都打印并发度与耗时）：
#   1) 发射 C    ：逐 TU `c6c -c --emit-c`，xargs -P JOBS 并行；
#                  某个 TU 失败就换 `--emit-ctu`（真 C ABI、不带运行时）；
#                  还失败 → 打印是哪个 TU、贴它的日志尾，并整体退成单 TU 合并。
#   2) 编译 .o   ：xargs -P JOBS 个 `gcc $CFLAGS -static -pthread -c`。
#   3) 链接      ：一次 `gcc $CFLAGS` 把 .o 链成 build/airouter-release。
#
# 正式 release 走 `make release`（native 0.7.0 + -O2）；本脚本只供
# `make release-c99` 对照使用，理由见文件头。
#
# 为什么第一段经常退成单 TU：
#   c6c 的 `--emit-c` 会把 import 进来的模块**内联进同一个 TU**，于是逐 TU
#   产物互相包含同一份运行时定义，链接必然重复定义 —— 只有把整个程序发射成
#   一个 TU 才链得起来（这也是 c6c 的 firmware / merge_c6 的做法）。脚本用
#   「合计体积 > 最大单文件 3 倍」判据识别这种重复，直接切单 TU，不去跑注定
#   失败的链接。真到了逐 TU 可链接的那天（c6c 支持 CTU+运行时分离），这段
#   并行代码不用改就能吃满核。
#
# 用法：
#   make release-c99                  # 对照路径（C6C_C99 默认 PATH 的 0.6.7）
#   C6C_C99=/path/to/c6c make release-c99
#   scripts/build_c99.sh              # JOBS 默认 min(nproc,16)
#   scripts/build_c99.sh -j 8         # 指定并发度（也可 JOBS=8）
#   CFLAGS='-O2 -static -pthread -w' scripts/build_c99.sh
#   OUT=build/airouter-release VERBOSE=1 scripts/build_c99.sh   # 打每段日志尾
set -u

cd "$(dirname "$0")/.." || exit 1

# -j N / -jN 解析
JOBS_ARG=""
while [ $# -gt 0 ]; do
    case "$1" in
        -j)
            JOBS_ARG=${2:-}
            shift 2 || shift
            ;;
        -j*)
            JOBS_ARG=${1#-j}
            shift
            ;;
        *)
            shift
            ;;
    esac
done

C6C=${C6C:-c6c}
C6_ROOT=${C6_ROOT:-/home/winger/c6}
C6C_RT=${C6C_RT:-}
CC=${CC:-gcc}
OUT=${OUT:-build/airouter-release}
WORK=${WORK:-build/c99}
CFLAGS=${CFLAGS:--O2 -static -pthread -w}
SHIM=${SHIM:-scripts/rt_abi.h}
VERBOSE=${VERBOSE:-0}

NPROC=$(nproc 2>/dev/null || echo 4)
JOBS=${JOBS_ARG:-${JOBS:-$NPROC}}
[ "$JOBS" -gt 16 ] && JOBS=16
[ "$JOBS" -lt 1 ] && JOBS=1

LOG="$WORK/log"
START_MS=$(date +%s%3N)

log() { printf 'build_c99: %s\n' "$*"; }
now_ms() { date +%s%3N; }
ms_since() { printf '%d.%03ds' $(( ($1) / 1000 )) $(( ($1) % 1000 )); }
size_of() { wc -c <"$1" | tr -d ' '; }

# 这是 C99 对照路径：判定的是「0.6.x + v1」可发射、「0.7.x + v2」不行
# （C99 后端未实现 async 帧）。直接跑本脚本（不经 make）时同样生效；
# SKIP_TOOLCHAIN=1 可跳过自检。
if [ "${SKIP_TOOLCHAIN:-0}" != "1" ]; then
    if ! bash scripts/toolchain_check.sh --c99 "$C6C"; then
        log "工具链不满足 C99 对照路径，停止（SKIP_TOOLCHAIN=1 可跳过自检）"
        exit 1
    fi
fi

# 源文件列表只有一个事实源：c6c.yaml（c6c list 除表头外就是 sources）。
SRCS=$("$C6C" list 2>/dev/null | tail -n +2 | grep -E '\.c6$')
if [ -z "$SRCS" ]; then
    log "c6c list 没给出源文件，退回 glob"
    SRCS=$(ls src/main.c6 src/air/*.c6 2>/dev/null)
fi
N_TU=$(printf '%s\n' "$SRCS" | wc -l | tr -d ' ')

mkdir -p "$WORK" "$LOG" "$WORK/tu" "$WORK/obj" "$WORK/single"
log "源文件 $N_TU 个；并发度 JOBS=$JOBS（nproc=$NPROC，上限 16）；CC=$CC"
log "CFLAGS=$CFLAGS"

tu_name() { printf '%s' "$1" | tr '/.' '__'; }

# ---------- 第一段：并行发射 C ----------
emit_tu() {
    local tu=$1 base
    local out_c out_ctu
    base=$(tu_name "$tu")
    out_c="$WORK/tu/$base.c"
    out_ctu="$WORK/tu/$base.ctu.c"
    if "$C6C" -include "$SHIM" -I src -I "$C6_ROOT" -c --emit-c -o "$out_c" \
            "$tu" >"$LOG/$base.emitc.log" 2>&1 && [ -s "$out_c" ]; then
        echo "$out_c"
        return 0
    fi
    if "$C6C" -include "$SHIM" -I src -I "$C6_ROOT" -c --emit-ctu \
            -o "$out_ctu" "$tu" >"$LOG/$base.ctu.log" 2>&1 && [ -s "$out_ctu" ]; then
        echo "$out_ctu"
        return 0
    fi
    echo "FAIL $tu" >&2
    return 1
}
export -f emit_tu tu_name
export C6C C6_ROOT C6C_RT WORK LOG SHIM

stage1() {
    local t0 t1 failed=0 total=0 max=0 sz f
    local -a files=()
    rm -f "$WORK"/tu/*.c "$WORK"/tu/*.ctu.c
    t0=$(now_ms)
    # 每个 TU 一个进程；结果行写进 files.txt，失败行进 fail.txt
    printf '%s\n' "$SRCS" | xargs -P "$JOBS" -I{} \
        bash -c 'emit_tu "$1"' _ {} \
        >"$WORK/files.txt" 2>"$WORK/fail.txt"
    t1=$(now_ms)
    if [ -s "$WORK/fail.txt" ]; then
        failed=$(grep -c '^FAIL' "$WORK/fail.txt")
        log "第一段：$failed/$N_TU 个 TU 发射失败（耗时 $(ms_since $((t1 - t0)))）"
        grep '^FAIL' "$WORK/fail.txt" | head -5 | sed 's/^/  /'
        if [ "$VERBOSE" = "1" ]; then
            while read -r _ tu; do
                base=$(tu_name "$tu")
                printf '  | %s 日志尾：\n' "$base"
                tail -3 "$LOG/$base.emitc.log" 2>/dev/null | sed 's/^/  | /'
            done < <(grep '^FAIL' "$WORK/fail.txt" | head -3)
        fi
    else
        log "第一段：$N_TU/$N_TU 个 TU 发射成功（并行度 $JOBS，耗时 $(ms_since $((t1 - t0)))）"
    fi
    while IFS= read -r f; do
        [ -n "$f" ] && [ -s "$f" ] && files+=("$f")
    done <"$WORK/files.txt"
    C_FILES=("${files[@]}")
    for f in "${C_FILES[@]}"; do
        sz=$(size_of "$f")
        total=$((total + sz))
        [ "$sz" -gt "$max" ] && max=$sz
    done
    log "第一段产物：${#C_FILES[@]} 个 .c，合计 $((total / 1024)) KiB，最大 $((max / 1024)) KiB"
    # 判据见文件头：逐 TU 产物互含同一份运行时 → 只有单 TU 能链接
    if [ "$max" -eq 0 ] || [ $((total / (max + 1))) -gt 3 ]; then
        log "判据：逐 TU 产物重复包含运行时定义（合计/最大 > 3）→ 切成单 TU 合并"
        return 1
    fi
    if [ "$failed" -gt 0 ]; then
        log "判据：有 TU 发射失败 → 切成单 TU 合并"
        return 1
    fi
    return 0
}

single_tu() {
    local t0 t1 c="$WORK/single/airouter.c" ins="src/main.c6"
    t0=$(now_ms)
    [ -f "$ins" ] || ins="$SRCS"
    log "退路：单 TU 合并（入口 $ins，c6c 顺 import 拉平）"
    # shellcheck disable=SC2086
    if ! "$C6C" -include "$SHIM" -I src -I "$C6_ROOT" --emit-c -o "$c" $ins \
            >"$LOG/single.emitc.log" 2>&1 || [ ! -s "$c" ]; then
        log "单 TU 合并也失败，$LOG/single.emitc.log 尾部："
        tail -5 "$LOG/single.emitc.log" | sed 's/^/  | /'
        return 1
    fi
    t1=$(now_ms)
    log "退路产物：$(size_of "$c") 字节 / $(grep -c '' "$c" | tr -d ' ') 行（耗时 $(ms_since $((t1 - t0)))）"
    C_FILES=("$c")
    return 0
}

# ---------- 第二段：并行 gcc -c ----------
compile_one() {
    local c=$1
    local base obj
    base=$(basename "$c" .c)
    obj="$WORK/obj/$base.o"
    if "$CC" $CFLAGS -c -o "$obj" "$c" >"$LOG/$base.gcc.log" 2>&1; then
        echo "$obj"
        return 0
    fi
    echo "FAIL $c" >&2
    return 1
}
export -f compile_one
export CC CFLAGS

stage2() {
    local t0 t1 f obj sz
    local -a objs=()
    rm -f "$WORK"/obj/*.o
    t0=$(now_ms)
    printf '%s\n' "${C_FILES[@]}" | xargs -P "$JOBS" -I{} \
        bash -c 'compile_one "$1"' _ {} \
        >"$WORK/objs.txt" 2>"$WORK/objfail.txt"
    t1=$(now_ms)
    if [ -s "$WORK/objfail.txt" ]; then
        log "第二段：有 .c 编译失败（耗时 $(ms_since $((t1 - t0)))）"
        while read -r _ f; do
            printf '  失败文件 %s，日志尾：\n' "$f"
            tail -5 "$LOG/$(basename "$f" .c).gcc.log" 2>/dev/null | sed 's/^/  | /'
        done <"$WORK/objfail.txt"
        return 1
    fi
    while IFS= read -r f; do [ -n "$f" ] && objs+=("$f"); done <"$WORK/objs.txt"
    OBJS=("${objs[@]}")
    log "第二段：${#OBJS[@]}/${#C_FILES[@]} 个 .o（并行度 $JOBS，耗时 $(ms_since $((t1 - t0)))）"
    return 0
}

# ---------- 第三段：链接 ----------
stage3() {
    local t0 t1
    t0=$(now_ms)
    if ! "$CC" $CFLAGS -o "$OUT" "${OBJS[@]}" >"$LOG/link.log" 2>&1; then
        log "第三段：链接失败，$LOG/link.log 尾部："
        tail -8 "$LOG/link.log" | sed 's/^/  | /'
        return 1
    fi
    t1=$(now_ms)
    log "第三段：链接完成（耗时 $(ms_since $((t1 - t0)))）"
    return 0
}

C_FILES=()
OBJS=()
T0=$(now_ms)
if ! stage1; then
    single_tu || { log "release 构建不成立（发射阶段全失败）"; exit 1; }
fi
stage2 || exit 1
stage3 || exit 1
T_TOTAL=$(( $(now_ms) - START_MS ))

# ---------- 产物审计：必须是静态 ELF ----------
if ! file "$OUT" | grep -q 'statically linked'; then
    log "产物不是静态链接：$(file "$OUT")"
    exit 1
fi
if readelf -dW "$OUT" 2>/dev/null | grep -q 'NEEDED'; then
    log "产物含 NEEDED 动态依赖"
    exit 1
fi
if readelf -lW "$OUT" 2>/dev/null | grep -q 'INTERP'; then
    log "产物含 INTERP（动态装载器）"
    exit 1
fi

log "gcc：$CC $CFLAGS -o $OUT <${#OBJS[@]} 个 .o>"
log "产物：$OUT（$(size_of "$OUT") 字节，静态 ELF，无 NEEDED / 无 INTERP）"
log "总耗时 $(ms_since $T_TOTAL)（并发度 $JOBS）"
