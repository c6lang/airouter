#!/usr/bin/env bash
# 网关基准（M10）：同一份负载分别打到「直连靶子」和「过网关」，比 rps。
#
#   门禁：ratio = proxy / direct，< 0.95 → GATE FAIL（exit 2），否则 GATE PASS。
#   真实 RTT 口径：用 --spawn-fake --spawn-latency-ms N --spawn-workers W 起
#   带有固定等待的假上游（默认阻塞延迟，延迟主导），直连与过网关打同一个靶子、
#   同并发同 worker 数。
#   靶子没起（gateway /healthz 不通）→ SKIP（exit 0）；没装 hey → SKIP（exit 0）。
#
# 用法：
#   bench/run_bench.sh --direct http://127.0.0.1:8899/v1/chat/completions \
#                      --target http://127.0.0.1:8080/v1/chat/completions \
#                      [--key sk-xxx] [--c 64] [--duration 10s] [--rounds 3]
#   bench/run_bench.sh --spawn-fake --direct-only        # 只量靶子自身
#   bench/run_bench.sh --spawn-fake --spawn-latency-ms 5 --spawn-workers 4 \
#       --spawn-port 8899 --direct-only                  # 真实 RTT 靶子自测
#
# 退出码：0 = PASS / SKIP，2 = FAIL（只有真的测出低于门禁才算失败）。
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
BODY="$ROOT/bench/body.json"

DIRECT=""
TARGET=""
KEY=""
CONC=64
DUR="10s"
ROUNDS=3
GATE="0.95"
DIRECT_ONLY=0
NO_HEALTHZ=0
SPAWN=""
SPAWN_PORT=8899
SPAWN_WORKERS=1
SPAWN_LATENCY_MS=0
PID_DIRECT=""
PID_TARGET=""

usage() {
    cat <<'EOF'
用法: bench/run_bench.sh --direct URL --target URL [选项]

  --direct URL       直连靶子的完整 URL（含 /v1/chat/completions）
  --target URL       过网关的完整 URL（含 /v1/chat/completions）
  --key KEY          Bearer key（可选；给了就带 authorization 头）
  --c N              并发（hey -c，默认 64）
  --duration D       hey -z（默认 10s）
  --rounds N         轮数，取中位数（默认 3）
  --spawn-fake[=BIN] 顺手把 bench 靶子拉起来（默认 build/fake_upstream）
  --spawn-port PORT  靶子端口（默认 8899）
  --spawn-workers N  靶子 worker 数（默认 1；>1 时自动加 --reuseport）
  --spawn-latency-ms N  靶子回包延迟（毫秒，默认 0；默认阻塞，门禁用 5/10）
  --pid-direct PID   直连靶子的 pid（打印 CPU/RSS 用，可省）
  --pid-target PID   网关的 pid（同上）
  --direct-only      只量直连一侧（自测靶子用，不做门禁）
  --no-healthz       跳过 <target>/healthz 探活（目标没有这个端点时用）
  -h, --help         这个

依赖: hey（rakyll/hey）。没有就 SKIP，不拦 CI。
EOF
}

say() { printf '%s\n' "$*"; }

need() {
    if [ "$#" -lt 2 ]; then
        say "bench: 选项 $1 少一个值"
        usage
        exit 0
    fi
}

pid_on_port() {
    local port=$1
    command -v ss >/dev/null 2>&1 || return 0
    ss -ltnpH "sport = :$port" 2>/dev/null \
        | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -1 || true
}

# 一个 pid 的 %cpu / rss（KB）；pid 不在就什么也不打
proc_stat() {
    local role=$1 pid=$2
    [ -n "$pid" ] || return 0
    ps -p "$pid" >/dev/null 2>&1 || return 0
    printf '  %-6s pid=%-7s %s\n' "$role" "$pid" \
        "$(ps -o pcpu=,rss= -p "$pid" | tr -s ' ' | sed 's/^ //')  # %cpu rss(KB)"
}

median() {
    sort -n | awk '{ a[NR] = $1 } END { if (NR) print a[int((NR + 1) / 2)] }'
}

# 跑一轮 hey，回 "rps 200数 非200数"；跑挂/没数字就回空。
# 为什么统计状态码：网关默认 per_user_rps=20，未调高时 429 回得比真实转发还快，
# 只看 rps 会把限流误判成 PASS；门禁必须要求全是 200。
run_hey() {
    local url=$1
    local auth=()
    local out=""

    if [ -n "$KEY" ]; then
        auth=(-H "authorization: Bearer $KEY")
    fi
    out=$(hey -m POST -D "$BODY" -T application/json -c "$CONC" -z "$DUR" \
              "${auth[@]}" "$url" 2>/dev/null \
          | awk '
              /Requests\/sec:/ { rps = $2 }
              /^  \[[0-9][0-9][0-9]\]/ {
                  gsub(/[\[\]]/, "", $1)
                  if ($1 == "200") ok += $2; else bad += $2
              }
              END {
                  if (rps != "") printf "%s %d %d", rps, ok, bad
              }') || true
    printf '%s' "$out"
}

while [ "$#" -gt 0 ]; do
    case "$1" in
    --direct) need "$@"; DIRECT=$2; shift 2 ;;
    --target) need "$@"; TARGET=$2; shift 2 ;;
    --key) need "$@"; KEY=$2; shift 2 ;;
    --c) need "$@"; CONC=$2; shift 2 ;;
    --duration) need "$@"; DUR=$2; shift 2 ;;
    --rounds) need "$@"; ROUNDS=$2; shift 2 ;;
    --spawn-fake=*) SPAWN=${1#*=}; shift ;;
    --spawn-fake) SPAWN="$ROOT/build/fake_upstream"; shift ;;
    --spawn-port) need "$@"; SPAWN_PORT=$2; shift 2 ;;
    --spawn-workers) need "$@"; SPAWN_WORKERS=$2; shift 2 ;;
    --spawn-latency-ms) need "$@"; SPAWN_LATENCY_MS=$2; shift 2 ;;
    --pid-direct) need "$@"; PID_DIRECT=$2; shift 2 ;;
    --pid-target) need "$@"; PID_TARGET=$2; shift 2 ;;
    --direct-only) DIRECT_ONLY=1; shift ;;
    --no-healthz) NO_HEALTHZ=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) say "bench: 不认识的选项 $1"; usage; exit 0 ;;
    esac
done

tmp=$(mktemp -d)
FAKE_PID=""
cleanup() {
    if [ -n "$FAKE_PID" ]; then
        kill "$FAKE_PID" 2>/dev/null || true
    fi
    wait 2>/dev/null || true
    rm -rf "$tmp"
}
trap cleanup EXIT INT TERM HUP

if ! command -v hey >/dev/null 2>&1; then
    say "SKIP: 需要 hey：apt install hey 或 go install github.com/rakyll/hey@latest"
    exit 0
fi
if [ ! -f "$BODY" ]; then
    say "SKIP: 缺负载文件 $BODY"
    exit 0
fi
if [ -n "$SPAWN" ]; then
    if [ ! -x "$SPAWN" ]; then
        say "SKIP: 靶子不在（$SPAWN）"
        say "      先构建：c6c -o build/fake_upstream bench/fake_upstream.c6"
        exit 0
    fi
    spawn_args=(--listen "127.0.0.1:$SPAWN_PORT"
        --workers "$SPAWN_WORKERS")
    if [ "$SPAWN_LATENCY_MS" -gt 0 ]; then
        spawn_args+=(--latency-ms "$SPAWN_LATENCY_MS")
    fi
    if [ "$SPAWN_WORKERS" -gt 1 ]; then
        spawn_args+=(--reuseport)
    fi
    "$SPAWN" "${spawn_args[@]}" >"$tmp/fake.log" 2>&1 &
    FAKE_PID=$!
    sleep 0.5
    if ! kill -0 "$FAKE_PID" 2>/dev/null; then
        say "SKIP: 靶子起不来（$SPAWN）"
        sed 's/^/      /' "$tmp/fake.log" || true
        exit 0
    fi
    if [ -z "$DIRECT" ]; then
        DIRECT="http://127.0.0.1:$SPAWN_PORT/v1/chat/completions"
    fi
    PID_DIRECT=$FAKE_PID
fi
if [ -z "$DIRECT" ]; then
    say "SKIP: 没给 --direct（直连靶子的 URL）"
    usage
    exit 0
fi
if [ "$DIRECT_ONLY" -eq 0 ] && [ -z "$TARGET" ]; then
    say "SKIP: 没给 --target（过网关的 URL）"
    usage
    exit 0
fi

if [ "$DIRECT_ONLY" -eq 0 ]; then
    base=$(printf '%s' "$TARGET" | sed -E 's#^(https?://[^/]+).*#\1#')
    if [ "$NO_HEALTHZ" -eq 0 ] \
        && ! curl -fsS -m 2 -o /dev/null "$base/healthz" 2>/dev/null; then
        say "SKIP: 网关未就绪（$base/healthz 不通）"
        exit 0
    fi
    if [ -z "$PID_TARGET" ]; then
        PID_TARGET=$(pid_on_port "$(printf '%s' "$base" | sed -E 's#.*:([0-9]+)$#\1#')")
    fi
fi
if [ -z "$PID_DIRECT" ] && [ -n "$DIRECT" ]; then
    PID_DIRECT=$(pid_on_port "$(printf '%s' "$DIRECT" \
        | sed -E 's#^https?://[^/]+:([0-9]+).*#\1#')")
fi

say "== bench（M10：网关开销）=="
say "host   : $(uname -sr)  nproc=$(nproc)"
say "rev    : ${BENCH_REV:-worktree}"
say "hey    : $(command -v hey)"
say "direct : $DIRECT"
if [ "$DIRECT_ONLY" -eq 0 ]; then
    say "target : $TARGET"
fi
say "load   : $(cat "$BODY")"
say "params : c=$CONC duration=$DUR rounds=$ROUNDS gate=ratio>=$GATE spawn_workers=$SPAWN_WORKERS spawn_latency_ms=$SPAWN_LATENCY_MS"
say "进程（跑之前，%cpu 是均值、rss 是 KB）"
proc_stat direct "$PID_DIRECT"
if [ "$DIRECT_ONLY" -eq 0 ]; then
    proc_stat target "$PID_TARGET"
fi
say ""

printf '%-5s %14s %14s %8s\n' "轮次" "direct rps" "target rps" "ratio"
drs=""
prs=""
i=1
while [ "$i" -le "$ROUNDS" ]; do
    if [ $((i % 2)) -eq 1 ]; then
        d_out=$(run_hey "$DIRECT")
        p_out=""
        [ "$DIRECT_ONLY" -eq 1 ] || p_out=$(run_hey "$TARGET")
    else
        p_out=""
        [ "$DIRECT_ONLY" -eq 1 ] || p_out=$(run_hey "$TARGET")
        d_out=$(run_hey "$DIRECT")
    fi
    if [ -z "$d_out" ]; then
        say "$i 轮直连没测出 rps（$DIRECT 不通？）"
        exit 0
    fi
    if [ "$DIRECT_ONLY" -eq 0 ] && [ -z "$p_out" ]; then
        say "$i 轮网关没测出 rps（$TARGET 不通？）"
        exit 0
    fi
    d=$(printf '%s' "$d_out" | awk '{ print $1 }')
    d_bad=$(printf '%s' "$d_out" | awk '{ print $3 }')
    p=$(printf '%s' "$p_out" | awk '{ print $1 }')
    p_bad=$(printf '%s' "$p_out" | awk '{ print $3 }')
    if [ "${d_bad:-0}" -gt 0 ] || [ "${p_bad:-0}" -gt 0 ]; then
        say "$i 轮出现非 200 响应（direct bad=${d_bad:-0}, target bad=${p_bad:-0}）"
        say "  直连应为假上游 200；网关请先调高限流（admin.limits.set）并确认 key/provider 可用"
        exit 2
    fi
    r=""
    if [ "$DIRECT_ONLY" -eq 0 ]; then
        r=$(awk -v p="$p" -v d="$d" \
            'BEGIN { if (d > 0) printf "%.4f", p / d; else print "-" }')
    fi
    printf '%-5s %14s %14s %8s\n' "$i" "$d" "${p:--}" "${r:--}"
    drs="$drs$d"$'\n'
    prs="$prs$p"$'\n'
    i=$((i + 1))
done

dm=$(printf '%s' "$drs" | median)
say ""
say "direct 中位数 : $dm rps"
if [ "$DIRECT_ONLY" -eq 1 ]; then
    say "进程（跑之后）"
    proc_stat direct "$PID_DIRECT"
    say "SKIP: --direct-only，不做门禁"
    exit 0
fi
pm=$(printf '%s' "$prs" | median)
ratio=$(awk -v p="$pm" -v d="$dm" \
    'BEGIN { if (d > 0) printf "%.4f", p / d; else printf "0" }')
say "target 中位数 : $pm rps"
say "ratio         : $ratio（门禁 >= $GATE）"
say "进程（跑之后）"
proc_stat direct "$PID_DIRECT"
proc_stat target "$PID_TARGET"
if awk -v r="$ratio" -v g="$GATE" 'BEGIN { exit !(r < g) }'; then
    say "GATE FAIL"
    exit 2
fi
say "GATE PASS"
exit 0
