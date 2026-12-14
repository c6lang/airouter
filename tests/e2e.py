#!/usr/bin/env python3
"""airouter M0 端到端冒烟测试：起真进程 → 打 HTTP → 干净退出。

断言（对应 M0 验收）：
  1. `--version` 打印 `airouter <VERSION>` 且退出码 0
  2. `--check` 退出码 0
  3. 起 `--listen 127.0.0.1:<临时端口>` 后 /healthz 返回 200 + {"ok":true}
  4. POST /v1/chat/completions 返回 501 且 body 是 OpenAI 形状的 JSON
  5. GET /v1/models 返回 501（M7 之前一律 501）
  6. GET /readyz、POST /mcp 返回 501（handler 是桩）
  7. 未知路径返回 404
  8. SIGTERM 后进程真的退出，不留残余进程

用法：python3 tests/e2e.py --bin build/airouter [-v]
"""

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request

OK = 0
FAILED = 0


def check(name, cond, detail=""):
    global OK, FAILED
    if cond:
        OK += 1
        print("PASS: %s" % name)
    else:
        FAILED += 1
        print("FAIL: %s%s" % (name, (" — " + detail) if detail else ""))


def free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def http(method, url, timeout=5.0, data=None):
    req = urllib.request.Request(url, method=method, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")


def wait_health(port, deadline_s=10.0):
    end = time.time() + deadline_s
    while time.time() < end:
        try:
            status, body = http("GET", "http://127.0.0.1:%d/healthz" % port, 1.0)
            if status == 200:
                return status, body
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(0.1)
    return 0, ""


def read_version(binary):
    out = subprocess.run([binary, "--version"], capture_output=True, text=True)
    return out


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("--bin", default="build/airouter")
    ap.add_argument("-v", "--verbose", action="store_true")
    args = ap.parse_args(argv)
    binary = os.path.abspath(args.bin)
    if not os.path.isfile(binary):
        print("FAIL: 找不到 %s（先 make debug）" % binary)
        return 1

    ver = read_version(binary)
    check("--version 退出码 0", ver.returncode == 0, str(ver.returncode))
    check(
        "--version 打印 airouter <版本>",
        ver.stdout.startswith("airouter ") and len(ver.stdout.strip()) > 10,
        ver.stdout.strip(),
    )

    chk = subprocess.run([binary, "--check"], capture_output=True, text=True)
    check("--check 退出码 0", chk.returncode == 0, str(chk.returncode))

    port = free_port()
    proc = subprocess.Popen(
        [binary, "--listen", "127.0.0.1:%d" % port],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        status, body = wait_health(port)
        check("/healthz 返回 200", status == 200, "拿到 %s" % status)
        check("/healthz body 是 {\"ok\":true}", body.strip() == '{"ok":true}', body)

        base = "http://127.0.0.1:%d" % port
        st, bd = http("POST", base + "/v1/chat/completions", data=b"{}")
        check("POST /v1/chat/completions 返回 501", st == 501, "拿到 %s" % st)
        try:
            doc = json.loads(bd)
            shape_ok = (
                isinstance(doc, dict)
                and isinstance(doc.get("error"), dict)
                and "message" in doc["error"]
                and doc["error"].get("type") == "not_implemented"
            )
        except (ValueError, KeyError):
            shape_ok = False
        check("501 body 是 OpenAI 形状的错误 JSON", shape_ok, bd[:80])

        st, _ = http("GET", base + "/v1/models")
        check("GET /v1/models 返回 501", st == 501, "拿到 %s" % st)
        st, _ = http("GET", base + "/readyz")
        check("GET /readyz 返回 501（桩）", st == 501, "拿到 %s" % st)
        st, _ = http("POST", base + "/mcp", data=b"{}")
        check("POST /mcp 返回 501（桩）", st == 501, "拿到 %s" % st)
        st, _ = http("GET", base + "/nope")
        check("未知路径返回 404", st == 404, "拿到 %s" % st)
    finally:
        alive_before = proc.poll() is None
        if alive_before:
            proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        check("进程响应 SIGTERM 后退出", proc.poll() is not None)
        if proc.poll() not in (0, -15):
            print("   注意：退出码 %s（M0 没有信号处理，SIGTERM 默认终止）" % proc.poll())
        if args.verbose:
            out = proc.stdout.read() if proc.stdout else ""
            print("--- 子进程输出 ---")
            print(out)

    remain = subprocess.run(
        ["pgrep", "-f", binary], capture_output=True, text=True
    )
    check("没有残留进程", remain.returncode != 0, remain.stdout.strip())

    print("%d 项检查，%d 失败" % (OK + FAILED, FAILED))
    return 0 if FAILED == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
