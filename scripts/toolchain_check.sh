#!/usr/bin/env bash
# 工具链自检：把「编译器 + 自带运行时」当成**一对**钉死，错配在构建入口叫出来。
#
# 为什么必须成对：c6c 会把 rt.c6 自动内联进每个 TU 的最前面，协程 ABI 由
# 「编译器 + 运行时」共同定义，两边版本代际必须一致：
#   - v1（~/.local/lib/c6/rt.c6）：每个挂起协程 CLONE_THREAD 一条 OS 线程 +
#     futex 令牌 + poll。连接数一涨，线程数跟着涨（实测 64 连接 69 线程，
#     c=256 时 rps 塌到 ~1k）。
#   - v2（<c6 源码树>/c6c/lib/rt.c6）：单线程状态机 + epoll，协程与线程脱钩
#     （实测 64 连接仍 2 线程，c=256 仍有 ~59k rps）。
# 两代运行时的协程符号不同名，错配是**链接期**才炸：
#   - 0.6.7 + v2 → 未定义的符号 '__c6_co_publish'（v2 只提供 __c6_co_new2）
#   - 0.7.0 + v1 → 未定义的符号 '__c6_co_arg2'（v1 没有 0.7 的新 ABI）
# 而且只有真的用到协程的 TU 才会炸——桩程序照样链接成功，所以必须提前判。
#
# 两种模式：
#   native（默认，debug/test/release 的前置）：必须 0.7.x + v2。0.7.0 的 C99
#     后端未实现 async 帧（parse_toplevel 直接拒绝），所以 release 只能 native。
#   --c99（release-c99 对照路径）：只允许 0.6.x + v1——0.6.7 的 C99 后端能发射
#     async，但运行时是 v1（高并发不可用，只作对照）；v2+0.6.7 照样是错配。
#
# 用法：
#   bash scripts/toolchain_check.sh                # native 判定
#   bash scripts/toolchain_check.sh --c99 [c6c]    # C99 对照路径判定
#   C6C=/path/c6c C6C_RT=/path/rt.c6 bash scripts/toolchain_check.sh
# 退出码：0 = 成对（或 C99 对照路径可发射）；1 = 错配 / 找不到 / 无法判定。
set -u

cd "$(dirname "$0")/.." || exit 1

MODE=native
if [ "${1:-}" = "--c99" ]; then
    MODE=c99
    shift
fi
C6C=${1:-${C6C:-c6c}}
C6_ROOT=${C6_ROOT:-/home/winger/c6}
C6C_RT=${C6C_RT:-}

say() { printf 'TOOLCHAIN: %s\n' "$*"; }

# 与 c6c 的 find_runtime() 同一套候选（c6c/src/parse_data.c6）：$C6C_RT 优先，
# 否则按编译器自身位置推 <dir>/lib、<dir>/../lib、新旧安装布局、源码树。
# 这样直接跑本脚本（不经 make）时，判的也是 c6c 真正会用的那份运行时。
resolve_rt() {
    local bin dir cand rt
    bin=$(command -v "$1" 2>/dev/null || printf '%s' "$1")
    bin=$(readlink -f "$bin" 2>/dev/null || printf '%s' "$bin")
    dir=$(dirname "$bin")
    for cand in "/lib/rt.c6" "/../lib/rt.c6" "/../c6/lib/rt.c6" \
                "/../lib/c6/rt.c6" "/../c6c/lib/rt.c6" "/../../c6c/lib/rt.c6"; do
        rt="$dir$cand"
        if [ -r "$rt" ]; then
            printf '%s' "$rt"
            return 0
        fi
    done
    if [ -r "lib/rt.c6" ]; then
        printf '%s' "lib/rt.c6"
        return 0
    fi
    return 1
}

# 版本是否 >= 0.7（v2 运行时需要 0.7.x 的协程 ABI）
ver_ge_07() {
    local v=$1 major minor rest
    case $v in
        [0-9]*.[0-9]*.[0-9]*) ;;
        *) return 1 ;;
    esac
    major=${v%%.*}
    rest=${v#*.}
    minor=${rest%%.*}
    [ "$major" -gt 0 ] || { [ "$major" -eq 0 ] && [ "$minor" -ge 7 ]; }
}

BIN=$(command -v "$C6C" 2>/dev/null || printf '%s' "$C6C")
if [ -z "$BIN" ] || [ ! -x "$BIN" ]; then
    say "找不到编译器（C6C=${C6C:-<空>}）；装 c6c 或显式传路径"
    exit 1
fi

VER=$("$BIN" --version 2>&1 | grep -oE 'c6c [0-9]+\.[0-9]+\.[0-9]+' \
      | head -1 | awk '{print $2}')
[ -n "$VER" ] || VER="未知"

if [ -n "$C6C_RT" ]; then
    if [ ! -r "$C6C_RT" ]; then
        say "运行时不存在或不可读：C6C_RT=$C6C_RT"
        exit 1
    fi
    RT=$C6C_RT
else
    RT=$(resolve_rt "$BIN") || {
        say "找不到运行时（C6C_RT 未设，且编译器 $BIN 周围没有 lib/rt.c6）"
        exit 1
    }
fi

SZ=$(wc -c <"$RT" | tr -d ' ')
if grep -q '__c6_co_new2' "$RT"; then
    KIND=v2
    DESCR="v2 单线程状态机 + epoll，协程不占线程"
elif grep -q '__c6_co_publish' "$RT"; then
    KIND=v1
    DESCR="v1 每协程一条 CLONE_THREAD 线程 + futex"
else
    KIND=unknown
    DESCR="无法判定（既无 __c6_co_new2 也无 __c6_co_publish）"
fi

say "c6c      = $BIN"
say "version  = $VER"
say "runtime  = $RT（$SZ 字节，$DESCR）"
say "mode     = $MODE"

if [ "$KIND" = "unknown" ]; then
    say "无法判定的运行时，拒绝继续（请换成 v1/v2 正本，别用改过的 rt.c6）"
    exit 1
fi

# ---------- C99 对照路径：只允许 0.6.x + v1 ----------
if [ "$MODE" = "c99" ]; then
    if [ "$KIND" = "v2" ]; then
        if ! ver_ge_07 "$VER"; then
            say "错配（v2 运行时 + 0.6.x 编译器会链接失败）"
            say "  $VER 发射旧协程符号 __c6_co_publish，v2 只提供 __c6_co_new2"
            say "  改法：release-c99 用 0.6.7 + v1；release 用 0.7.0 + v2（native）"
            exit 1
        fi
        say "C99 后端与 0.7.x 不兼容（async 帧未实现，parse_toplevel 直接拒绝）"
        say "  对照路径请用 0.6.7 + v1：make C6C_C99=\$(command -v c6c) release-c99"
        exit 1
    fi
    # KIND = v1
    if ver_ge_07 "$VER"; then
        say "错配（v1 运行时 + 0.7.x 编译器会链接失败）"
        say "  $VER 发射新协程符号 __c6_co_arg2/__c6_co_new2，v1 只提供 __c6_co_publish"
        say "  改法：C99 对照路径一律用 0.6.7 + v1（make release-c99 已默认）"
        exit 1
    fi
    say "C99 对照路径：$VER + v1 可发射（async 由 C99 后端展开）；"
    say "  但 v1 运行时每协程一条线程，高并发塌方，**禁止**用它跑性能门禁"
    say "c99-ok c6c $VER + rt v1（仅对照，不作门禁）"
    exit 0
fi

# ---------- native：必须 0.7.x + v2 ----------
if [ "$KIND" = "v1" ]; then
    say "v1 运行时，协程会退化成每协程一线程（高并发下吞吐塌方）"
    say "  证据：空载 5 线程 → 64 空闲连接 69 线程；"
    say "        hey c=8 63k / c=64 20k / c=256 1k rps"
    say "  改法：C6C_RT=$C6_ROOT/c6c/lib/rt.c6 + 0.7.x 编译器（make 已默认）"
    exit 1
fi

if ! ver_ge_07 "$VER"; then
    say "错配（v2 运行时 + 0.6.x 编译器会链接失败）"
    say "  $VER 发射旧协程符号 __c6_co_publish，v2 运行时只提供 __c6_co_new2"
    say "  症状：链接期「未定义的符号 '__c6_co_publish'」，桩程序看不出来"
    say "  改法：make 默认已用 $C6_ROOT/c6c/build/c6c，别用 PATH 里的 0.6.7"
    exit 1
fi

say "只有 native 能配 0.7.0+v2；C99 后端在 0.7.0 未实现 async，"
say "且 0.6.7 只配 v1，所以 release 必须 native"
say "ok c6c $VER + rt v2 (epoll)"
exit 0
