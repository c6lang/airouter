#!/usr/bin/env python3
"""airouter 端到端测试 runner（真进程 + 假上游，三态 PASS / FAIL / SKIP）。

三态语义：
  PASS  断言成立；
  FAIL  接口存在（不是 501）但值/状态码不对，或进程没干净退出；
  SKIP  功能还没实现：收到 501、约定标记缺失、或依赖的前置用例没 PASS。
        桩态下（M0）runner 必须是 `PASS>=3 / FAIL=0 / SKIP 若干` 且 exit 0。

为什么用「串行 + needs 依赖」而不是并行：几乎所有用例都要先有管理员 JWT，
再建用户、建 key、注册供应商，才有 chat 可测。并行只会把失败原因搅成一片。

用例失败时打印：最近 8 次完整请求/响应（Authorization 已脱敏）、所有假上游
`--record` 文件尾部 5 行、被测进程日志尾部 20 行 —— 定位时不用重跑。

用法：
  python3 tests/e2e.py [-v] [--require-all] [--port-base 18700]
                       [--bin build/airouter] [--keep]
  AIR_E2E_BIN=/path/to/airouter python3 tests/e2e.py

不做：不联网、不要求 Redis/TLS、不测性能（bench/ 的活）、不读机器上已有目录。
"""

import argparse
import atexit
import json
import os
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback

# ---- 固定约定（与 docs/ 对齐；只在这里改） ----

ADMIN_EMAIL = "admin@e2e.local"
ADMIN_PWD = "e2e-Admin-Pass-42"
USER_EMAIL = "alice@e2e.local"
USER_PWD = "alice-Pass-2025"
MODEL = "e2e-model"
PROVIDER = "e2e-up"
UPSTREAM_KEY = "sk-upstream-e2e"
UPSTREAM_CONTENT = "hello from fake upstream"
EXPECTED_USAGE = {"prompt_tokens": 11, "completion_tokens": 7,
                  "total_tokens": 18}
TOOLS = ["api.call", "api.describe", "api.list", "api.version"]
LOGIN_PATHS = ("/auth/login", "/admin/login")
WEB_CSS_PATHS = (
    "/ui/css/app.css",
    "/ui/css/user.css",
    "/ui/css/playground.css",
    "/ui/css/admin.css",
    "/ui/css/explorer.css",
)
WEB_JS_PATHS = (
    "/ui/js/dom.js",
    "/ui/js/api.js",
    "/ui/js/app.js",
    "/ui/js/views-auth.js",
    "/ui/js/views-dashboard.js",
    "/ui/js/views-user.js",
    "/ui/js/views-playground.js",
    "/ui/js/views-admin.js",
    "/ui/js/views-explorer.js",
)
WEB_404_PATHS = (
    "/ui/nope",
    "/ui/../etc/passwd",
    "/ui/%2e%2e/%2e%2e/etc/passwd",
    "/ui/js/",
    "/ui/css/app.css/",
)
SENSITIVE_HEADERS = ("authorization", "x-api-key", "api-key", "cookie")

PER_CASE_TIMEOUT = 30.0   # 单用例上限（任务书要求）
TOTAL_TIMEOUT = 300.0     # 整体上限 5 分钟
MAX_REQUEST_BYTES = 1 << 20  # 起进程时钉死 1 MiB，neg-413 才有意义
BODY_PREVIEW = 2048

LIVE_PROCS = []


class Skip(Exception):
    """功能未实现 —— 不是失败。"""


class Fail(Exception):
    """断言不成立 —— 是失败。"""


# =====================================================================
# 文本 / JSON / 脱敏
# =====================================================================


def mask_secret(value):
    """Authorization / key 一律脱敏，失败诊断里也不许出现明文。"""
    if not value:
        return value
    prefix = ""
    if value.lower().startswith("bearer "):
        prefix = "Bearer "
        value = value[7:]
    if len(value) <= 12:
        return prefix + "***"
    return prefix + value[:10] + "…" + value[-4:]


def clip(data, limit=BODY_PREVIEW):
    """body 前 limit 个字符（解释成文本，坏字节替换掉）。"""
    if isinstance(data, bytes):
        text = data.decode("utf-8", "replace")
    else:
        text = str(data)
    if len(text) > limit:
        text = text[:limit] + "…(共 %d 字节)" % len(data)
    return text


def is_hex(text, length=None):
    if not isinstance(text, str):
        return False
    if length is not None and len(text) != length:
        return False
    if not text:
        return False
    return all(ch in "0123456789abcdefABCDEF" for ch in text)


def parse_json_text(text, what):
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        raise Fail("%s 的 text 不是 JSON: %r" % (what, str(text)[:200]))


def load_json_file(path):
    try:
        with open(path, encoding="utf-8") as fp:
            return json.load(fp)
    except OSError as exc:
        raise Fail("读不了 %s: %s" % (path, exc))
    except ValueError as exc:
        raise Fail("%s 不是合法 JSON: %s" % (path, exc))


# =====================================================================
# 极简 HTTP/1.1 客户端（只用标准库；保留每次 recv 的时间戳）
# =====================================================================


class Resp:
    def __init__(self, status, reason, header_pairs, body, segments):
        self.status = status
        self.reason = reason
        self.header_pairs = header_pairs
        self.body = body
        self.segments = segments  # [(recv 时刻, 原始字节)]，流式计时用
        self._headers = {}
        for key, value in header_pairs:
            low = key.lower()
            if low in self._headers:
                self._headers[low] += ", " + value
            else:
                self._headers[low] = value

    @property
    def text(self):
        return self.body.decode("utf-8", "replace")

    def header(self, name, default=""):
        return self._headers.get(name.lower(), default)

    def json(self):
        try:
            return json.loads(self.text)
        except ValueError:
            raise Fail("响应 body 不是 JSON: %r" % clip(self.body, 300))


def _split_head(buf):
    index = buf.find(b"\r\n\r\n")
    if index < 0:
        return None, None
    return buf[:index].decode("latin-1", "replace"), buf[index + 4:]


def _head_headers(head):
    lines = head.split("\r\n")
    headers = {}
    for line in lines[1:]:
        if ":" not in line:
            continue
        key, value = line.split(":", 1)
        headers[key.strip().lower()] = value.strip()
    return headers


def _status_code(head):
    parts = head.split("\r\n", 1)[0].split(" ", 2)
    if len(parts) < 2 or not parts[1].isdigit():
        return 0
    return int(parts[1])


def _dechunk(body):
    """chunked 解码；数据还不完整返回 None，完整则返回解出来的字节。"""
    out = b""
    index = 0
    while index < len(body):
        line_end = body.find(b"\r\n", index)
        if line_end < 0:
            return None
        size_text = body[index:line_end].split(b";", 1)[0].strip()
        try:
            size = int(size_text, 16)
        except ValueError:
            return None
        if size == 0:
            return out
        start = line_end + 2
        end = start + size
        if end + 2 > len(body):
            return None
        out += body[start:end]
        index = end + 2
    return None


def _progress(buf):
    """响应收全了吗：'head' / 'body' / 'eof' / 'done'。"""
    head, body = _split_head(buf)
    if head is None:
        return "head"
    status = _status_code(head)
    if status in (204, 304):
        return "done"
    headers = _head_headers(head)
    if "chunked" in headers.get("transfer-encoding", "").lower():
        return "done" if _dechunk(body) is not None else "body"
    if "content-length" in headers:
        try:
            need = int(headers["content-length"].split(",")[0].strip())
        except ValueError:
            return "done"
        return "done" if len(body) >= need else "body"
    return "eof"


def _parse_response(buf, segments):
    head, raw_body = _split_head(buf)
    if head is None:
        raise Fail("响应头不完整（收到 %d 字节）: %r" % (len(buf), buf[:200]))
    lines = head.split("\r\n")
    parts = lines[0].split(" ", 2)
    if len(parts) < 2 or not parts[1].isdigit():
        raise Fail("坏状态行: %r" % lines[0][:120])
    status = int(parts[1])
    reason = parts[2] if len(parts) > 2 else ""
    pairs = []
    headers = {}
    for line in lines[1:]:
        if not line:
            continue
        if ":" not in line:
            raise Fail("坏响应头行: %r" % line[:120])
        key, value = line.split(":", 1)
        key = key.strip()
        value = value.strip()
        pairs.append((key, value))
        headers[key.lower()] = value
    if status in (204, 304):
        body = b""
    elif "chunked" in headers.get("transfer-encoding", "").lower():
        decoded = _dechunk(raw_body)
        if decoded is None:
            raise Fail("chunked 响应不完整（收到 %d 字节）" % len(raw_body))
        body = decoded
    elif "content-length" in headers:
        try:
            need = int(headers["content-length"].split(",")[0].strip())
        except ValueError:
            raise Fail("Content-Length 不是整数: %r" % headers["content-length"])
        body = raw_body[:need]
    else:
        body = raw_body
    return Resp(status, reason, pairs, body, segments)


def _read_all(sock, prefix, timeout):
    deadline = time.time() + timeout
    buf = prefix
    segments = []
    if prefix:
        segments.append((time.time(), prefix))
    while True:
        state = _progress(buf)
        if state == "done":
            break
        remain = deadline - time.time()
        if remain <= 0:
            raise Fail("读响应超时（%s，已收 %d 字节）" % (state, len(buf)))
        sock.settimeout(remain)
        try:
            part = sock.recv(65536)
        except socket.timeout:
            raise Fail("读响应超时（%s，已收 %d 字节）" % (state, len(buf)))
        except OSError as exc:
            raise Fail("读响应失败: %s（已收 %d 字节）" % (exc, len(buf)))
        if not part:
            break
        buf += part
        segments.append((time.time(), part))
    return _parse_response(buf, segments)


def _exchange(sock, head, body, timeout, early_grace):
    sock.sendall(head)
    prefix = b""
    if early_grace > 0:
        # 先给服务端一个「只看 Content-Length 就拒」的机会：
        # 大 body 的 413 常在客户端还没发完体时就回了，强行 sendall 会撞 RST。
        sock.settimeout(early_grace)
        try:
            prefix = sock.recv(65536)
        except socket.timeout:
            prefix = b""
        except OSError:
            prefix = b""
    if not prefix and body:
        sock.settimeout(timeout)
        try:
            sock.sendall(body)
        except OSError:
            # 服务端已经关连接：响应可能已到，交给 _read_all 判断
            pass
    return _read_all(sock, prefix, timeout)


def http_call(host, port, method, path, headers=None, body=b"", timeout=5.0,
              early_grace=0.0):
    """发一个 `Connection: close` 请求并读完整响应（不做连接复用）。"""
    hdrs = list((headers or {}).items())
    body = body or b""
    names = {key.lower() for key, _ in hdrs}
    lines = ["%s %s HTTP/1.1" % (method, path)]
    for key, value in hdrs:
        lines.append("%s: %s" % (key, value))
    if "host" not in names:
        lines.append("Host: %s:%d" % (host, port))
    if "connection" not in names:
        lines.append("Connection: close")
    if "content-length" not in names and (body or method in ("POST", "PUT",
                                                             "PATCH")):
        lines.append("Content-Length: %d" % len(body))
    raw = ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1")
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
    except OSError as exc:
        raise Fail("连不上 %s:%d: %s" % (host, port, exc))
    try:
        return _exchange(sock, raw, body, timeout, early_grace)
    finally:
        try:
            sock.close()
        except OSError:
            pass


def describe_request(method, path, headers, body):
    lines = [">>> %s %s HTTP/1.1" % (method, path)]
    for key, value in headers.items():
        shown = value
        if key.lower() in SENSITIVE_HEADERS:
            shown = mask_secret(value)
        lines.append("    %s: %s" % (key, shown))
    if body:
        lines.append("    body(%d): %s" % (len(body), clip(body)))
    return "\n".join(lines)


def describe_response(resp):
    lines = ["<<< %d %s" % (resp.status, resp.reason)]
    for key, value in resp.header_pairs:
        lines.append("    %s: %s" % (key, value))
    lines.append("    body(%d): %s" % (len(resp.body), clip(resp.body)))
    return "\n".join(lines)


# =====================================================================
# 进程：被测节点 / 假上游
# =====================================================================


def free_port(base):
    for port in range(base, base + 400):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
            return port
        except OSError:
            continue
        finally:
            sock.close()
    raise Fail("在 %d..%d 之间找不到空闲端口" % (base, base + 400))


def read_line_timeout(stream, timeout):
    """从 Popen 的 stdout 读一行（用 select 防永久阻塞）。"""
    fd = stream.fileno()
    try:
        ready, _, _ = select.select([fd], [], [], timeout)
    except OSError:
        return ""
    if not ready:
        return ""
    return stream.readline()


def kill_proc(proc, timeout=5.0):
    if proc is None:
        return None
    if proc.poll() is None:
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=timeout)
            except (OSError, subprocess.TimeoutExpired):
                pass
    return proc.poll()


def _kill_all():
    for proc in list(LIVE_PROCS):
        try:
            if proc.poll() is None:
                proc.kill()
        except OSError:
            pass


atexit.register(_kill_all)


class Node:
    def __init__(self, name, proc, port, directory, out_path, err_path):
        self.name = name
        self.proc = proc
        self.host = "127.0.0.1"
        self.port = port
        self.dir = directory
        self.out_path = out_path
        self.err_path = err_path
        self.healthz_ok = False

    def log_tail(self, count=20):
        lines = []
        for path in (self.out_path, self.err_path):
            try:
                with open(path, "rb") as fp:
                    data = fp.read().decode("utf-8", "replace")
            except OSError:
                continue
            lines.extend(data.splitlines()[-count:])
        return "\n".join(lines)


class Fake:
    def __init__(self, name, proc, port, record_path):
        self.name = name
        self.proc = proc
        self.port = port
        self.record_path = record_path

    def records(self):
        if not os.path.exists(self.record_path):
            return []
        out = []
        try:
            with open(self.record_path, encoding="utf-8",
                      errors="replace") as fp:
                for line in fp:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        continue
        except OSError:
            return out
        return out

    def chats(self):
        rows = []
        for row in self.records():
            path = str(row.get("path", "")).split("?", 1)[0]
            if path == "/v1/chat/completions":
                rows.append(row)
        return rows


# =====================================================================
# 用例上下文
# =====================================================================


class Ctx:
    def __init__(self, binary, args):
        self.bin = binary
        self.verbose = args.verbose
        self.keep = args.keep
        self.port_base = args.port_base
        self.tmpdir = tempfile.mkdtemp(prefix="airouter-e2e-")
        self.nodes = {}
        self.fakes = {}
        self.case_traces = []
        self.jwt = None
        self.api_key = None
        self.key_prefix = None
        self._store_style = None

    def store_args(self, directory):
        """兼容两种 CLI：`--store file --dir D` 与 `--store file://D`。

        docs/CONFIG.md 现在是前者；任务书示例写的是后者。一次 --help 探测决定，
        不要两边都传（可能互相覆盖）。
        """
        if self._store_style is None:
            try:
                helped = subprocess.run([self.bin, "--help"],
                                        capture_output=True, text=True,
                                        timeout=10)
                text = helped.stdout or ""
            except (OSError, subprocess.SubprocessError):
                text = ""
            self._store_style = "url" if "file://" in text else "kind"
        if self._store_style == "url":
            return ["--store", "file://" + directory]
        return ["--store", "file", "--dir", directory]

    # ---- 节点 ----

    def node(self, name="node1"):
        node = self.nodes.get(name)
        if node is None:
            raise Fail("节点 %s 没起来" % name)
        return node

    def start_node(self, name, directory=None, extra=(), node_id=None,
                   timeout=5.0):
        if name in self.nodes:
            return self.nodes[name]
        directory = directory or os.path.join(self.tmpdir, name)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        port = free_port(self.port_base)
        self.port_base = port + 1
        logdir = os.path.join(self.tmpdir, "logs")
        os.makedirs(logdir, exist_ok=True)
        out_path = os.path.join(logdir, name + ".out")
        err_path = os.path.join(logdir, name + ".err")
        argv = [
            self.bin,
            "--listen", "127.0.0.1:%d" % port,
        ]
        argv.extend(self.store_args(directory))
        argv.extend([
            "--node-id", node_id or ("e2e-" + name),
            "--workers", "2",
            "--max-request-bytes", str(MAX_REQUEST_BYTES),
            "--state-poll-ms", "200",
            "--admin-email", ADMIN_EMAIL,
            "--admin-password", ADMIN_PWD,
        ])
        argv.extend(extra)
        out = open(out_path, "wb")
        err = open(err_path, "wb")
        try:
            proc = subprocess.Popen(argv, stdout=out, stderr=err,
                                    stdin=subprocess.DEVNULL)
        finally:
            out.close()
            err.close()
        LIVE_PROCS.append(proc)
        node = Node(name, proc, port, directory, out_path, err_path)
        self.nodes[name] = node
        try:
            wait_health(port, timeout)
        except Fail as exc:
            raise Fail(
                "节点 %s 启动失败（%s）：%s\n--- stderr 尾部 ---\n%s"
                % (name, " ".join(argv), exc, node.log_tail(30))
            )
        node.healthz_ok = True
        return node

    def state_path(self, node_name="node1"):
        return os.path.join(self.node(node_name).dir, "state.json")

    def state_doc(self):
        path = self.state_path("node1")
        if not os.path.exists(path):
            return None
        return load_json_file(path)

    # ---- 假上游 ----

    def start_fake(self, name, mode="ok", latency_ms=None, chunks=3,
                   fail_count=2):
        if name in self.fakes:
            return self.fakes[name]
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              "fake_upstream.py")
        record_path = os.path.join(self.tmpdir, "records", name + ".jsonl")
        os.makedirs(os.path.dirname(record_path), exist_ok=True)
        if os.path.exists(record_path):
            os.unlink(record_path)
        logdir = os.path.join(self.tmpdir, "logs")
        os.makedirs(logdir, exist_ok=True)
        argv = [sys.executable, script, "--port", "0", "--mode", mode,
                "--record", record_path, "--chunks", str(chunks),
                "--fail-count", str(fail_count)]
        if latency_ms is not None:
            argv.extend(["--latency-ms", str(latency_ms)])
        err = open(os.path.join(logdir, "fake-" + name + ".err"), "wb")
        try:
            proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=err,
                                    stdin=subprocess.DEVNULL, text=True,
                                    bufsize=1)
        finally:
            err.close()
        LIVE_PROCS.append(proc)
        line = read_line_timeout(proc.stdout, 5.0)
        if not line.startswith("LISTEN "):
            code = kill_proc(proc)
            raise Fail("假上游 %s 启动失败（stdout=%r, exit=%s）"
                       % (name, line, code))
        try:
            port = int(line.split()[1])
        except (IndexError, ValueError):
            kill_proc(proc)
            raise Fail("假上游 %s 的 LISTEN 行无法解析: %r" % (name, line))
        fake = Fake(name, proc, port, record_path)
        self.fakes[name] = fake
        return fake

    def fake(self, name):
        fake = self.fakes.get(name)
        if fake is None:
            raise Fail("假上游 %s 不存在" % name)
        return fake

    # ---- HTTP ----

    def http(self, method, path, json_body=None, raw_body=None, headers=None,
             token=None, timeout=5.0, early_grace=0.0, node_name="node1"):
        node = self.node(node_name)
        hdrs = dict(headers or {})
        if token:
            hdrs["Authorization"] = "Bearer " + token
        if raw_body is not None:
            body = raw_body
            hdrs.setdefault("Content-Type", "application/json")
        elif json_body is not None:
            body = json.dumps(json_body).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        else:
            body = b""
        # 诊断里要看到「完整请求」，所以把 http_call 会自动补的头也显式列出
        traced = dict(hdrs)
        traced.setdefault("Host", "%s:%d" % (node.host, node.port))
        traced.setdefault("Connection", "close")
        if body or method in ("POST", "PUT", "PATCH"):
            traced.setdefault("Content-Length", str(len(body)))
        resp = http_call(node.host, node.port, method, path, traced, body,
                         timeout=timeout, early_grace=early_grace)
        self._trace(method, path, traced, body, resp)
        return resp

    def post_json(self, path, doc, token=None, timeout=5.0,
                  node_name="node1"):
        return self.http("POST", path, json_body=doc, token=token,
                         timeout=timeout, node_name=node_name)

    def _trace(self, method, path, headers, body, resp):
        self.case_traces.append(
            describe_request(method, path, headers, body)
            + "\n"
            + describe_response(resp)
        )
        if len(self.case_traces) > 8:
            del self.case_traces[0]

    # ---- MCP 小工具 ----

    def mcp_raw(self, path, doc, token=None, timeout=5.0):
        resp = self.post_json(path, doc, token=token, timeout=timeout)
        if resp.status == 501:
            raise Skip("%s 还是 501（MCP 未实现）" % path)
        if resp.status == 404:
            raise Skip("%s 未实现（404）" % path)
        if resp.status in (401, 403):
            raise Fail("%s 返回 %d（鉴权未通过）" % (path, resp.status))
        if resp.status != 200:
            raise Fail("%s 返回 %d" % (path, resp.status))
        return resp

    def mcp_tool(self, path, tool, arguments, token=None):
        doc = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
               "params": {"name": tool, "arguments": arguments}}
        resp = self.mcp_raw(path, doc, token=token)
        body = resp.json()
        err = body.get("error")
        if err is not None:
            raise Fail("%s 返回 JSON-RPC 错误: %r" % (tool, err))
        result = body.get("result")
        if not isinstance(result, dict):
            raise Fail("%s 的 result 不是对象: %r" % (tool, body))
        return result

    def mcp_text(self, path, tool, arguments, token=None):
        result = self.mcp_tool(path, tool, arguments, token=token)
        content = result.get("content")
        if not isinstance(content, list) or not content:
            raise Fail("%s 的 result.content 不是非空数组" % tool)
        first = content[0]
        text = first.get("text") if isinstance(first, dict) else None
        if not isinstance(text, str):
            raise Fail("%s 的 content[0].text 缺失" % tool)
        return bool(result.get("isError")), text

    def mcp_op(self, op, args, token=None, path="/admin/mcp"):
        iserr, text = self.mcp_text(path, "api.call",
                                    {"op": op, "args": args}, token=token)
        if iserr:
            return False, text
        doc = parse_json_text(text, "api.call " + op)
        if isinstance(doc, dict) and "result" in doc:
            doc = doc["result"]
        return True, doc

    def mcp_require(self, op, args, token=None):
        ok, out = self.mcp_op(op, args, token=token)
        if ok:
            return out
        text = str(out)
        if text.startswith("UNSUP") or text.startswith("NOTFOUND"):
            raise Skip("操作 %s 未实现: %s" % (op, text[:120]))
        raise Fail("api.call %s 失败: %s" % (op, text[:200]))

    # ---- 诊断 ----

    def begin_case(self):
        self.case_traces = []

    def need_jwt(self):
        if not self.jwt:
            raise Skip("没有管理员 JWT（login-ok 未通过）")
        return self.jwt

    def record_tails(self, count=5):
        lines = []
        for name, fake in self.fakes.items():
            if not os.path.exists(fake.record_path):
                continue
            try:
                with open(fake.record_path, encoding="utf-8",
                          errors="replace") as fp:
                    rows = fp.readlines()[-count:]
            except OSError:
                continue
            lines.append("--- 假上游 %s record 尾部 %d 行 ---" % (name, count))
            lines.extend(row.rstrip() for row in rows)
        return lines

    def diagnostics(self):
        lines = []
        if self.case_traces:
            lines.append("--- 最近 %d 次请求/响应 ---" % len(self.case_traces))
            lines.extend(self.case_traces)
        lines.extend(self.record_tails())
        for name, node in self.nodes.items():
            tail = node.log_tail(20)
            if tail:
                lines.append("--- 节点 %s 日志尾部 ---" % name)
                lines.extend(tail.splitlines())
        return "\n".join(lines)

    # ---- 清理 ----

    def cleanup(self):
        problems = []
        for name, node in self.nodes.items():
            code = kill_proc(node.proc)
            if node.healthz_ok and code not in (0, -signal.SIGTERM):
                problems.append(
                    "节点 %s 退出码 %s（应 0 或 -SIGTERM）" % (name, code)
                )
        for fake in self.fakes.values():
            kill_proc(fake.proc)
        if not self.keep:
            shutil.rmtree(self.tmpdir, ignore_errors=True)
        return problems


def wait_health(port, timeout):
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            resp = http_call("127.0.0.1", port, "GET", "/healthz", {},
                             b"", timeout=1.0)
            if resp.status == 200:
                return resp
            last = "status %d" % resp.status
        except (Fail, OSError) as exc:
            last = str(exc)
        time.sleep(0.05)
    raise Fail("healthz 未在 %.1fs 内返回 200（%s）"
               % (timeout, last or "无响应"))


# =====================================================================
# 注册/查询辅助（MCP 操作）
# =====================================================================


def register_provider(ctx, fake, provider, key=UPSTREAM_KEY):
    token = ctx.need_jwt()
    return ctx.mcp_require("admin.provider.upsert", {
        "id": provider,
        "base_url": "http://127.0.0.1:%d" % fake.port,
        "api_key": key,
        "timeout_ms": 2000,
        "first_byte_ms": 2000,
    }, token=token)


def register_model(ctx, model, upstream=None):
    token = ctx.need_jwt()
    return ctx.mcp_require("admin.model.upsert", {
        "name": model,
        "upstream": upstream or model,
    }, token=token)


def bind_model(ctx, model, provider, priority):
    token = ctx.need_jwt()
    return ctx.mcp_require("admin.bind", {
        "model": model,
        "provider": provider,
        "weight": 100,
        "priority": priority,
    }, token=token)


def login(ctx, email, password):
    """返回 (命中的路径, 响应)。两个候选路径都 404 才 SKIP。"""
    for path in LOGIN_PATHS:
        resp = ctx.post_json(path, {"email": email, "password": password})
        if resp.status == 404:
            continue
        return path, resp
    raise Skip("没有登录端点（%s 都 404）" % "、".join(LOGIN_PATHS))


def chat_choices_content(doc):
    """从 chat.completion 里取 choices[0].message.content，缺字段就 FAIL。"""
    choices = doc.get("choices")
    if not isinstance(choices, list) or not choices:
        raise Fail("响应没有 choices 数组: %r" % clip(json.dumps(doc)))
    first = choices[0]
    message = first.get("message") if isinstance(first, dict) else None
    if not isinstance(message, dict):
        raise Fail("choices[0].message 缺失: %r" % clip(json.dumps(first)))
    content = message.get("content")
    if not isinstance(content, str):
        raise Fail("choices[0].message.content 不是字符串: %r" % (content,))
    return content


# =====================================================================
# 用例
# =====================================================================


def case_version(ctx):
    run = subprocess.run([ctx.bin, "--version"], capture_output=True,
                         text=True, timeout=10)
    if run.returncode != 0:
        raise Fail("--version 退出码 %s（stderr: %s）"
                   % (run.returncode, run.stderr.strip()[:200]))
    line = run.stdout.strip().splitlines()[0] if run.stdout.strip() else ""
    parts = line.split()
    if len(parts) < 2 or parts[0] != "airouter":
        raise Fail("--version 输出不像 `airouter <版本>`: %r" % line[:120])


def case_check(ctx):
    run = subprocess.run([ctx.bin, "--check"], capture_output=True, text=True,
                         timeout=10)
    if run.returncode != 0:
        raise Fail("--check 退出码 %s（stderr: %s）"
                   % (run.returncode, run.stderr.strip()[:200]))
    helped = subprocess.run([ctx.bin, "--help"], capture_output=True,
                            text=True, timeout=10)
    if helped.returncode != 0:
        raise Fail("--help 退出码 %s" % helped.returncode)
    if "--listen" not in helped.stdout:
        raise Fail("--help 没列出 --listen")


def case_liveness(ctx):
    resp = ctx.http("GET", "/healthz")
    if resp.status != 200:
        raise Fail("/healthz 返回 %d（应 200）" % resp.status)
    doc = resp.json()
    if not isinstance(doc, dict):
        raise Fail("/healthz body 不是 JSON 对象: %r" % clip(resp.body))


def case_healthz(ctx):
    resp = ctx.http("GET", "/healthz")
    if resp.status != 200:
        raise Fail("/healthz 返回 %d（应 200）" % resp.status)
    doc = resp.json()
    if not isinstance(doc, dict):
        raise Fail("/healthz body 不是 JSON 对象: %r" % clip(resp.body))
    missing = [key for key in ("role", "version") if not doc.get(key)]
    if missing:
        raise Skip("/healthz 还没有 %s（桩态只回 %r）"
                   % ("/".join(missing), clip(resp.body, 80)))


def case_bootstrap(ctx):
    path = ctx.state_path("node1")
    if not os.path.exists(path):
        raise Skip("首启没有生成 %s（Store/State 未实现）" % path)
    doc = load_json_file(path)
    if not isinstance(doc, dict):
        raise Fail("%s 顶层不是 JSON 对象" % path)
    version = doc.get("version")
    if not isinstance(version, int):
        raise Skip("state.json 没有整数 version 字段（文档格式未定）")
    if version < 1:
        raise Fail("首启 state.json version=%d（应 >= 1）" % version)

    # 第二次启动复用同一份 Store：版本只能增，不能倒退
    node2 = ctx.start_node("node2", directory=ctx.node("node1").dir,
                           node_id="e2e-bootstrap-reuse")
    again = load_json_file(path)
    if not isinstance(again, dict):
        raise Fail("二次启动后 %s 顶层不是 JSON 对象" % path)
    version2 = again.get("version")
    if not isinstance(version2, int):
        raise Fail("二次启动后 version 变成 %r" % (version2,))
    if version2 < version:
        raise Fail("二次启动版本倒退：%d → %d" % (version, version2))
    if ctx.verbose:
        print("    bootstrap: version %d → %d（%s 复用 Store）"
              % (version, version2, node2.name))


def case_login_bad(ctx):
    path, resp = login(ctx, ADMIN_EMAIL, "definitely-wrong-pass")
    if resp.status == 501:
        raise Skip("%s 还是 501（认证未实现）" % path)
    if resp.status != 401:
        raise Fail("错口令登录返回 %d（应 401）" % resp.status)
    doc = resp.json()
    err = doc.get("error") if isinstance(doc, dict) else None
    if not isinstance(err, dict) or not err.get("message"):
        raise Fail("401 body 不是 OpenAI 形状的错误: %r" % clip(resp.body))
    if err.get("type") != "authentication_error":
        raise Fail("401 error.type 应为 authentication_error，实际 %r"
                   % err.get("type"))

    missing = ctx.post_json(path, {"email": ADMIN_EMAIL})
    if missing.status == 501:
        raise Skip("%s 还是 501（认证未实现）" % path)
    if missing.status != 400:
        raise Fail("缺 password 登录返回 %d（应 400）" % missing.status)


def case_login_ok(ctx):
    path, resp = login(ctx, ADMIN_EMAIL, ADMIN_PWD)
    if resp.status == 501:
        raise Skip("%s 还是 501（登录未实现）" % path)
    if resp.status != 200:
        raise Fail("正确口令登录返回 %d（应 200）" % resp.status)
    doc = resp.json()
    token = doc.get("token") if isinstance(doc, dict) else None
    if not isinstance(token, str) or not token:
        raise Fail("登录响应没有 token: %r" % clip(resp.body))
    if token.count(".") != 2:
        raise Fail("token 不是 JWT（应有两处 '.'）: %r" % token[:40])
    if doc.get("token_type") not in (None, "Bearer"):
        raise Fail("token_type 应为 Bearer，实际 %r" % doc.get("token_type"))
    ctx.jwt = token

    guarded = ctx.http("GET", "/admin/state", token=token)
    if guarded.status == 200:
        return
    if guarded.status in (401, 403):
        raise Fail("/admin/state 拒绝了刚签发的 JWT（%d）" % guarded.status)
    if guarded.status == 501:
        raise Skip("/admin/state 还是 501（管理面未实现）")
    if guarded.status != 404:
        raise Fail("/admin/state 返回 %d" % guarded.status)

    # API.md 里没有 /admin/state：退化为 /admin/mcp 的 api.version 验 JWT
    req = {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
           "params": {"name": "api.version", "arguments": {}}}
    probe = ctx.post_json("/admin/mcp", req, token=token)
    if probe.status == 501:
        raise Skip("/admin/state 与 /admin/mcp 都未实现（桩态）")
    if probe.status in (401, 403):
        raise Fail("/admin/mcp 拒绝了刚签发的 JWT（%d）" % probe.status)
    if probe.status != 200:
        raise Fail("/admin/mcp 返回 %d" % probe.status)
    body = probe.json()
    if body.get("error"):
        raise Fail("api.version 返回 JSON-RPC 错误: %r" % body["error"])
    if "result" not in body:
        raise Fail("/admin/mcp 响应不是 JSON-RPC: %r" % clip(probe.body))


def case_admin_create_user(ctx):
    token = ctx.need_jwt()
    spec = {"email": USER_EMAIL, "password": USER_PWD, "role": "user",
            "name": "E2E Alice"}
    out = ctx.mcp_require("admin.user.create", spec, token=token)
    if not isinstance(out, dict):
        raise Fail("admin.user.create 返回不是对象: %r" % (out,))
    if not isinstance(out.get("uid"), int):
        raise Fail("新建用户没有整数 uid: %r" % (out,))
    if out.get("email") != USER_EMAIL:
        raise Fail("新建用户 email 不一致: %r" % out.get("email"))

    ok, err = ctx.mcp_op("admin.user.create", spec, token=token)
    if ok:
        raise Fail("重复创建同一个用户应失败，却成功了")
    code = str(err).split(":", 1)[0].strip()
    if code != "CONFLICT":
        raise Fail("重复建用户应返回 CONFLICT，实际 %r" % str(err)[:160])

    doc = ctx.state_doc()
    if not isinstance(doc, dict) or not isinstance(doc.get("users"), list):
        return
    row = None
    for user in doc["users"]:
        if isinstance(user, dict) and user.get("email") == USER_EMAIL:
            row = user
            break
    if row is None:
        raise Fail("state.json 的 users[] 里找不到新建用户 %s" % USER_EMAIL)
    alt = row.get("pwd_alt")
    if alt not in (None, "") and not is_hex(alt, 32):
        raise Fail("pwd_alt 应是 32 hex（或空=用全局盐），实际 %r" % (alt,))
    if not is_hex(row.get("pwd_md5"), 32):
        raise Fail("pwd_md5 应是 32 hex，实际 %r" % (row.get("pwd_md5"),))


def case_admin_create_key(ctx):
    token = ctx.need_jwt()
    out = ctx.mcp_require("admin.key.create",
                          {"email": USER_EMAIL, "name": "e2e-key"},
                          token=token)
    if not isinstance(out, dict):
        raise Fail("admin.key.create 返回不是对象: %r" % (out,))
    secret = out.get("secret")
    prefix = out.get("prefix")
    if not isinstance(secret, str) or not secret.startswith("sk-air-"):
        raise Fail("key.create 没返回 sk-air- 明文 secret: %r" % (out,))
    if not isinstance(prefix, str) or not secret.startswith(prefix):
        raise Fail("prefix %r 不是 secret 的前缀" % (prefix,))
    if len(secret) != len("sk-air-") + 32:
        raise Fail("secret 应形如 sk-air-<32hex>（39 字节），实际 %d 字节"
                   % len(secret))
    ctx.api_key = secret
    ctx.key_prefix = prefix

    listed = ctx.mcp_require("admin.key.list", {"email": USER_EMAIL},
                             token=token)
    if isinstance(listed, list):
        items = listed
    elif isinstance(listed, dict):
        items = listed.get("keys")
    else:
        items = None
    if not isinstance(items, list) or not items:
        raise Fail("admin.key.list 没有返回非空数组: %r" % (listed,))
    if secret in json.dumps(items):
        raise Fail("admin.key.list 泄漏了明文 secret（只应返回前缀 + sha256）")
    row = None
    for item in items:
        if isinstance(item, dict) and item.get("prefix") == prefix:
            row = item
            break
    if row is None:
        raise Fail("key.list 里找不到刚建的 prefix %s" % prefix)
    if "secret" in row:
        raise Fail("key.list 行里不该有 secret 字段: %r" % (row,))
    digest = row.get("sha256")
    if digest is not None and not is_hex(digest, 64):
        raise Fail("key.list 的 sha256 应是 64 hex，实际 %r" % (digest,))


def case_mcp_tools_list(ctx):
    token = ctx.need_jwt()
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                       "clientInfo": {"name": "airouter-e2e",
                                      "version": "1"}}}
    resp = ctx.mcp_raw("/mcp", init, token=token)
    body = resp.json()
    result = body.get("result")
    if not isinstance(result, dict):
        raise Fail("initialize 没有 result 对象: %r" % clip(resp.body))
    protocol = result.get("protocolVersion")
    if not isinstance(protocol, str) or not protocol:
        raise Skip("initialize 没有 protocolVersion（协议层未实现）")
    info = result.get("serverInfo")
    if not isinstance(info, dict) or info.get("name") != "airouter":
        raise Fail("serverInfo.name 应为 airouter: %r" % (info,))
    if not isinstance(result.get("capabilities"), dict):
        raise Fail("initialize 没有 capabilities 对象: %r" % (result,))

    note = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    noted = ctx.post_json("/mcp", note, token=token)
    if noted.status not in (200, 204):
        raise Fail("notifications/initialized 应 204，实际 %d" % noted.status)
    if noted.status == 204 and noted.body:
        raise Fail("204 不应有 body，实际 %r" % clip(noted.body, 100))

    listed = ctx.mcp_raw("/mcp", {"jsonrpc": "2.0", "id": 2,
                                  "method": "tools/list", "params": {}},
                         token=token)
    result = listed.json().get("result")
    if not isinstance(result, dict):
        raise Fail("tools/list 没有 result 对象: %r" % clip(listed.body))
    tools = result.get("tools")
    if not isinstance(tools, list):
        raise Skip("tools/list 没有 tools 数组")
    names = [tool.get("name") for tool in tools if isinstance(tool, dict)]
    if len(tools) != 4:
        raise Fail("tools/list 应恰好 4 个工具，实际 %d: %r"
                   % (len(tools), names))
    if sorted(names) != TOOLS:
        raise Fail("工具名不符（应为 %r，实际 %r）" % (TOOLS, names))
    for tool in tools:
        if not isinstance(tool.get("inputSchema"), dict):
            raise Fail("工具 %r 缺 inputSchema" % tool.get("name"))


def case_mcp_call_list(ctx):
    token = ctx.need_jwt()
    iserr, text = ctx.mcp_text("/mcp", "api.version", {}, token=token)
    if iserr:
        raise Fail("api.version 返回 isError: %s" % text[:200])
    version_doc = parse_json_text(text, "api.version")
    total = version_doc.get("ops_total", version_doc.get("ops"))
    if total is None:
        raise Skip("api.version 没有 ops_total（操作注册表未实现）")
    if not isinstance(total, int) or total < 1:
        raise Fail("api.version.ops_total 应是正整数: %r" % (total,))
    # ops_visible 是「当前身份可见数」；非超管看到的 ops_total 会更大
    visible = version_doc.get("ops_visible")
    expected_total = visible if isinstance(visible, int) else total

    iserr, text = ctx.mcp_text("/mcp", "api.list", {"limit": 1000},
                               token=token)
    if iserr:
        raise Fail("api.list 返回 isError: %s" % text[:200])
    listing = parse_json_text(text, "api.list")
    ops = listing.get("ops")
    if not isinstance(ops, list):
        raise Skip("api.list 没有 ops 数组")
    if not ops:
        raise Fail("api.list 返回空数组（至少应有一条可见操作）")
    if len(ops) > total:
        raise Fail("api.list 返回 %d 条，比 ops_total=%d 还多"
                   % (len(ops), total))
    for row in ops:
        if not isinstance(row, dict) or not isinstance(row.get("op"), str):
            raise Fail("api.list 的行不是 {op:...}: %r" % (row,))
        if "input_schema" in row or "inputSchema" in row:
            raise Fail("api.list 行 %r 不该带 schema（渐进披露）"
                       % row.get("op"))
        # 按紧凑 JSON（无多余空格）算字节，贴近服务端实际写出的体积
        size = len(json.dumps(row, ensure_ascii=False,
                              separators=(",", ":")).encode("utf-8"))
        if size > 200:
            raise Fail("api.list 行 %r 有 %d 字节（上限 200）"
                       % (row.get("op"), size))

    # 默认分页：页大小有界，has_more 与可见操作总数自洽
    iserr, text = ctx.mcp_text("/mcp", "api.list", {}, token=token)
    if iserr:
        raise Fail("api.list（默认参数）返回 isError: %s" % text[:200])
    page = parse_json_text(text, "api.list")
    page_ops = page.get("ops")
    if not isinstance(page_ops, list):
        raise Fail("api.list（默认参数）没有 ops 数组")
    if len(page_ops) > 50:
        raise Fail("api.list 默认页大小应 <= 50，实际 %d" % len(page_ops))
    if isinstance(page.get("total"), int) and page["total"] != expected_total:
        raise Fail("api.list 的 total=%d 与 api.version 的可见数=%d 不一致"
                   % (page["total"], expected_total))
    if expected_total > len(page_ops) and page.get("has_more") is not True:
        raise Fail("总数=%d > 本页 %d，has_more 应为 true，实际 %r"
                   % (expected_total, len(page_ops), page.get("has_more")))


def case_mcp_unknown_op(ctx):
    token = ctx.need_jwt()
    req = {"jsonrpc": "2.0", "id": 41, "method": "tools/call",
           "params": {"name": "api.call",
                      "arguments": {"op": "e2e.no.such.op", "args": {}}}}
    resp = ctx.post_json("/admin/mcp", req, token=token)
    if resp.status == 501:
        raise Skip("/admin/mcp 还是 501（MCP 未实现）")
    if resp.status >= 500:
        raise Fail("未知 op 返回 HTTP %d（协议错误应是 JSON-RPC -32602）"
                   % resp.status)
    doc = resp.json()
    err = doc.get("error")
    if not isinstance(err, dict):
        result = doc.get("result")
        detail = result
        if isinstance(result, dict):
            content = result.get("content")
            text = ""
            if isinstance(content, list) and content:
                first = content[0]
                text = first.get("text", "") if isinstance(first, dict) else ""
            detail = {"isError": result.get("isError"), "text": text[:160]}
        raise Fail("未知 op 应返回 JSON-RPC error -32602（任务书 §14），"
                   "实际 HTTP %d result=%r" % (resp.status, detail))
    if err.get("code") != -32602:
        raise Fail("未知 op 的 error.code 应是 -32602，实际 %r（message=%r）"
                   % (err.get("code"), err.get("message")))


def case_chat_nonstream(ctx):
    token = ctx.need_jwt()
    if not ctx.api_key:
        raise Skip("没有 API key（admin-create-key 未通过）")
    fake = ctx.start_fake("ok", mode="ok", chunks=3)
    register_provider(ctx, fake, PROVIDER)
    register_model(ctx, MODEL)
    bind_model(ctx, MODEL, PROVIDER, 10)

    spec = {"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}
    sent = len(json.dumps(spec).encode("utf-8"))
    resp = ctx.post_json("/v1/chat/completions", spec, token=ctx.api_key,
                         timeout=10.0)
    if resp.status == 501:
        raise Skip("/v1/chat/completions 还是 501（数据面未实现）")
    if resp.status == 401:
        raise Fail("API key 鉴权失败（401）")
    if resp.status != 200:
        raise Fail("非流式 chat 返回 %d（应 200）" % resp.status)
    if "application/json" not in resp.header("content-type").lower():
        raise Fail("非流式响应 Content-Type 应是 application/json，实际 %r"
                   % resp.header("content-type"))
    doc = resp.json()
    content = chat_choices_content(doc)
    if content != UPSTREAM_CONTENT:
        raise Fail("content 与假上游不一致：%r != %r"
                   % (content, UPSTREAM_CONTENT))
    usage = doc.get("usage")
    if usage != EXPECTED_USAGE:
        raise Fail("usage 没有原样透传：%r != %r" % (usage, EXPECTED_USAGE))

    rows = fake.chats()
    if not rows:
        raise Fail("假上游没收到 /v1/chat/completions（路由没打通）")
    row = rows[-1]
    expected_auth = "Bearer " + UPSTREAM_KEY
    if row.get("auth") != expected_auth:
        raise Fail("上游收到的 Authorization 是 %r（应为 %r）"
                   % (row.get("auth"), expected_auth))
    if ctx.api_key and ctx.api_key in json.dumps(row):
        raise Fail("客户端 API key 泄漏到了上游请求里")
    lengths = [pair for pair in row.get("headers", [])
               if pair and str(pair[0]).lower() == "content-length"]
    if len(lengths) > 1:
        raise Fail("上游请求有 %d 个 Content-Length: %r"
                   % (len(lengths), [pair[1] for pair in lengths]))
    if row.get("body_len") != sent:
        raise Fail("上游 body_len=%r，网关应原样透传（我方 %d 字节）"
                   % (row.get("body_len"), sent))


def case_chat_stream(ctx):
    if not ctx.api_key:
        raise Skip("没有 API key（admin-create-key 未通过）")
    fake = ctx.fake("ok")
    chunks = 3
    spec = {"model": MODEL, "stream": True,
            "messages": [{"role": "user", "content": "ping"}]}
    resp = ctx.post_json("/v1/chat/completions", spec, token=ctx.api_key,
                         timeout=10.0)
    if resp.status == 501:
        raise Skip("/v1/chat/completions 还是 501（流式未实现）")
    if resp.status != 200:
        raise Fail("流式 chat 返回 %d（应 200）" % resp.status)
    ctype = resp.header("content-type", "").lower()
    if "text/event-stream" not in ctype:
        raise Fail("流式响应 Content-Type 应是 text/event-stream，实际 %r"
                   % resp.header("content-type"))

    payloads = []
    for line in resp.body.split(b"\n"):
        if line.startswith(b"data:"):
            payloads.append(line[len(b"data:"):].strip())
    if len(payloads) != chunks + 1:
        raise Fail("SSE data 事件应 %d 条（%d 块 + [DONE]），实际 %d: %r"
                   % (chunks + 1, chunks, len(payloads),
                      [p[:40] for p in payloads]))
    if payloads[-1] != b"[DONE]":
        raise Fail("最后一条事件应是 [DONE]，实际 %r" % payloads[-1][:80])
    for payload in payloads[:-1]:
        if not payload.startswith(b"{"):
            raise Fail("SSE 数据块不是 JSON: %r" % payload[:80])

    data_segments = [(stamp, part) for stamp, part in resp.segments
                     if b"data:" in part]
    if len(data_segments) >= 2:
        spread = data_segments[-1][0] - data_segments[0][0]
        if spread <= 0.0:
            raise Fail("SSE 各块之间没有时间差（不是逐块透传）")
        if ctx.verbose:
            print("    chat-stream: %d 块在 %.3fs 内逐块到达（%d 次读）"
                  % (len(payloads) - 1, spread, len(data_segments)))
    elif ctx.verbose:
        print("    chat-stream: 所有块在一次读里到达（块数正确，"
              "服务端/内核合并了）")


def case_failover(ctx):
    token = ctx.need_jwt()
    if not ctx.api_key:
        raise Skip("没有 API key（admin-create-key 未通过）")
    # 任务书口径：5 家 provider，2 家坏（一家 503、一家 429），3 家健康
    bad1 = ctx.start_fake("fail-bad1", mode="fail-first", fail_count=1000)
    bad2 = ctx.start_fake("fail-bad2", mode="429")
    goods = [
        ("e2e-good1", ctx.start_fake("fail-good1", mode="ok")),
        ("e2e-good2", ctx.start_fake("fail-good2", mode="ok")),
        ("e2e-good3", ctx.start_fake("fail-good3", mode="ok")),
    ]
    model = "e2e-failover"
    try:
        ctx.mcp_op("admin.limits.set", {"max_attempts": 3}, token=token)
    except (Skip, Fail):
        pass  # 可选前置：默认 max_attempts=3 也够（坏1 → 坏2 → 好）
    register_provider(ctx, bad1, "e2e-bad1")
    register_provider(ctx, bad2, "e2e-bad2")
    for provider, fake in goods:
        register_provider(ctx, fake, provider)
    register_model(ctx, model)
    # priority 大者优先：坏的高，健康的低 —— 必须重试才能成功
    bind_model(ctx, model, "e2e-bad1", 100)
    bind_model(ctx, model, "e2e-bad2", 90)
    for offset, (provider, _fake) in enumerate(goods):
        bind_model(ctx, model, provider, 80 - offset * 10)

    spec = {"model": model, "messages": [{"role": "user", "content": "ping"}]}
    resp = ctx.post_json("/v1/chat/completions", spec, token=ctx.api_key,
                         timeout=20.0)
    if resp.status == 501:
        raise Skip("/v1/chat/completions 还是 501（数据面未实现）")
    if resp.status != 200:
        raise Fail("故障转移后应 200，实际 %d: %s"
                   % (resp.status, clip(resp.body, 300)))
    content = chat_choices_content(resp.json())
    if content != UPSTREAM_CONTENT:
        raise Fail("故障转移后 content 不对: %r" % (content,))

    tried_bad1 = bad1.chats()
    tried_bad2 = bad2.chats()
    if not tried_bad1:
        raise Fail("优先级最高的坏上游没被尝试")
    if not tried_bad2:
        raise Fail("第二个坏上游没被尝试（应重试到下一个候选）")
    hit_goods = [(provider, fake.chats())
                 for provider, fake in goods if fake.chats()]
    if not hit_goods:
        raise Fail("5 家 provider 里 3 家健康，却没有任何一家收到重试请求")
    first_good = hit_goods[0][1][0]
    if first_good.get("time_ms", 0) < tried_bad1[0].get("time_ms", 0):
        raise Fail("健康上游的请求早于坏上游，说明不是重试")
    provider_header = resp.header("x-air-provider")
    good_names = [provider for provider, _fake in goods]
    if provider_header:
        if provider_header not in good_names:
            raise Fail("X-Air-Provider=%r（应是健康上游之一）" % provider_header)
        if provider_header not in [name for name, _rows in hit_goods]:
            raise Fail("X-Air-Provider=%r 但没有收到对应的上游请求"
                       % provider_header)


def case_neg_404(ctx):
    resp = ctx.http("GET", "/nope")
    if resp.status != 404:
        raise Fail("/nope 返回 %d（应 404）" % resp.status)
    if resp.body.strip():
        doc = resp.json()
        if not isinstance(doc.get("error"), dict):
            raise Fail("404 body 不是 OpenAI 形状的错误: %r" % clip(resp.body))


def case_neg_401(ctx):
    if not ctx.api_key:
        raise Skip("没有 API key（admin-create-key 未通过）")
    spec = {"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}
    resp = ctx.post_json("/v1/chat/completions", spec)
    if resp.status == 501:
        raise Skip("/v1/chat/completions 还是 501（鉴权未实现）")
    if resp.status != 401:
        raise Fail("无 key 访问返回 %d（应 401）" % resp.status)
    doc = resp.json()
    err = doc.get("error") if isinstance(doc, dict) else None
    if not isinstance(err, dict) or not err.get("message"):
        raise Fail("401 body 不是 OpenAI 形状的错误: %r" % clip(resp.body))
    if err.get("type") != "authentication_error":
        raise Fail("401 error.type 应为 authentication_error，实际 %r"
                   % err.get("type"))

    bad = ctx.post_json("/v1/chat/completions", spec,
                        token="sk-air-" + "0" * 32)
    if bad.status == 501:
        raise Skip("/v1/chat/completions 还是 501（鉴权未实现）")
    if bad.status != 401:
        raise Fail("伪造 key 返回 %d（应 401）" % bad.status)


def case_neg_413(ctx):
    if not ctx.api_key:
        raise Skip("没有 API key（admin-create-key 未通过）")
    big = "x" * (2 * 1024 * 1024)  # 2 MiB > 启动参数 --max-request-bytes 1 MiB
    payload = json.dumps({"model": MODEL,
                          "messages": [{"role": "user", "content": big}]})
    resp = ctx.http("POST", "/v1/chat/completions", token=ctx.api_key,
                    raw_body=payload.encode("utf-8"), timeout=10.0,
                    early_grace=0.3)
    if resp.status == 501:
        raise Skip("/v1/chat/completions 还是 501（上限检查未实现）")
    if resp.status != 413:
        raise Fail("2 MiB body 返回 %d（应 413，启动时已设 1 MiB）"
                   % resp.status)
    doc = resp.json()
    err = doc.get("error") if isinstance(doc, dict) else None
    if not isinstance(err, dict) or not err.get("message"):
        raise Fail("413 body 不是 OpenAI 形状的错误: %r" % clip(resp.body))
    alive = ctx.http("GET", "/healthz")
    if alive.status != 200:
        raise Fail("413 之后 /healthz 返回 %d（进程可能挂了）" % alive.status)


def case_cluster_two_nodes(ctx):
    helped = subprocess.run([ctx.bin, "--help"], capture_output=True, text=True,
                            timeout=10)
    if helped.returncode != 0:
        raise Skip("--help 退出码 %s，无法探测 --role" % helped.returncode)
    if "--role" not in helped.stdout:
        raise Skip("--role 未支持（桩态没有集群角色）")
    ctx.start_node("proxy", directory=ctx.node("node1").dir,
                   extra=["--role", "proxy"], node_id="e2e-proxy")

    probes = []
    for name in ("node1", "proxy"):
        health = ctx.http("GET", "/healthz", timeout=3.0, node_name=name)
        if health.status != 200:
            raise Fail("%s 的 /healthz 返回 %d" % (name, health.status))
        probes.append(health.body)
        version = ctx.http("GET", "/version", timeout=3.0, node_name=name)
        if version.status == 200:
            probes.append(version.body)
        elif version.status != 501:
            raise Fail("%s 的 /version 返回 %d" % (name, version.status))

    blob = "\n".join(chunk.decode("utf-8", "replace")
                     for chunk in probes).lower()
    if "leader" not in blob:
        raise Skip("节点角色没有在 /healthz 或 /version 暴露 leader"
                   "（%d 个探针）" % len(probes))


def _expect_web_ok(ctx, path, content_type, must_contain=()):
    """GET 一个 Web UI 资源：200 + Content-Type + 非空 body + 关键片段。"""
    resp = ctx.http("GET", path)
    if resp.status != 200:
        raise Fail("GET %s 返回 %d（应 200）: %s"
                   % (path, resp.status, clip(resp.body, 160)))
    ctype = resp.header("content-type").lower()
    if content_type not in ctype:
        raise Fail("GET %s 的 Content-Type=%r（应含 %s）"
                   % (path, resp.header("content-type"), content_type))
    if not resp.body.strip():
        raise Fail("GET %s 返回空 body（状态 200，Content-Type=%r）"
                   % (path, resp.header("content-type")))
    text = resp.text
    for needle in must_contain:
        if needle not in text:
            raise Fail("GET %s 的 body 缺少 %r（%d 字节，片段: %r）"
                       % (path, needle, len(resp.body),
                          clip(resp.body, 160)))
    return resp


def _expect_web_status(ctx, method, path, expected, json_body=None):
    if json_body is not None:
        resp = ctx.post_json(path, json_body)
    else:
        resp = ctx.http(method, path)
    if resp.status != expected:
        raise Fail("%s %s 返回 %d（应 %d）: %s"
                   % (method, path, resp.status, expected,
                      clip(resp.body, 160)))
    return resp


def _expect_web_404_json(ctx, path):
    resp = ctx.http("GET", path)
    if resp.status != 404:
        raise Fail("GET %s 返回 %d（应 404）: %s"
                   % (path, resp.status, clip(resp.body, 160)))
    if not resp.body.strip():
        raise Fail("GET %s 的 404 body 为空（应 JSON）" % path)
    try:
        json.loads(resp.text)
    except ValueError:
        raise Fail("GET %s 的 404 body 不是 JSON（%d 字节）: %r"
                   % (path, len(resp.body), clip(resp.body, 160)))
    return resp


def case_web_ui(ctx):
    if "node1" not in ctx.nodes:
        ctx.start_node("node1")

    root = _expect_web_ok(ctx, "/", "text/html")
    text = root.text
    if "<!doctype html" not in text.lower():
        raise Fail("GET / 的 HTML 缺少 <!doctype html（%d 字节）: %r"
                   % (len(root.body), clip(root.body, 200)))
    for needle in ('id="app"', "/ui/js/app.js",
                   "/ui/vendor/bootstrap.min.css"):
        if needle not in text:
            raise Fail("GET / 的 HTML 缺少 %r（%d 字节）: %r"
                       % (needle, len(root.body), clip(root.body, 200)))

    ui_root = _expect_web_ok(ctx, "/ui/", "text/html")
    if 'id="app"' not in ui_root.text:
        raise Fail("GET /ui/ 的 HTML 缺少 id=\"app\"（%d 字节）: %r"
                   % (len(ui_root.body), clip(ui_root.body, 200)))
    if ui_root.body != root.body and ctx.verbose:
        print("    web-ui: /ui/ 与 / 的 HTML 不同（%d vs %d 字节）"
              % (len(ui_root.body), len(root.body)))
    _expect_web_ok(ctx, "/ui", "text/html")

    for path in WEB_CSS_PATHS:
        _expect_web_ok(ctx, path, "text/css")
    for path in WEB_JS_PATHS:
        _expect_web_ok(ctx, path, "javascript")
    _expect_web_ok(ctx, "/ui/vendor/bootstrap.min.css", "text/css",
                   must_contain=("Bootstrap",))
    _expect_web_ok(ctx, "/ui/vendor/bootstrap.bundle.min.js", "javascript",
                   must_contain=("Bootstrap",))

    for path in WEB_404_PATHS:
        _expect_web_404_json(ctx, path)

    _expect_web_status(ctx, "POST", "/ui/", 405, json_body={})
    _expect_web_status(ctx, "POST", "/ui/js/app.js", 405, json_body={})
    _expect_web_ok(ctx, "/ui/", "text/html")

    alive = ctx.http("GET", "/healthz")
    if alive.status != 200:
        raise Fail("/healthz 在 Web UI 用例后返回 %d（应仍 200）"
                   % alive.status)
    nope = ctx.http("GET", "/nope")
    if nope.status != 404:
        raise Fail("/nope 返回 %d（应仍 404）" % nope.status)
    if nope.body.strip():
        doc = nope.json()
        if not isinstance(doc, dict) or not isinstance(doc.get("error"),
                                                       dict):
            raise Fail("/nope 404 body 不是 OpenAI 形状的错误: %r"
                       % clip(nope.body))


def _find_chromium():
    for name in ("chromium", "chromium-browser", "google-chrome",
                 "google-chrome-stable"):
        path = shutil.which(name)
        if path:
            return path
    for path in ("/usr/bin/chromium", "/usr/bin/chromium-browser",
                 "/usr/bin/google-chrome"):
        if os.path.isfile(path):
            return path
    return None


def case_web_ui_browser(ctx):
    browser = _find_chromium()
    if not browser:
        raise Skip("没有 chromium/chrome，跳过 headless DOM 检查")
    if "node1" not in ctx.nodes:
        ctx.start_node("node1")
    node = ctx.node("node1")
    url = "http://%s:%d/ui/" % (node.host, node.port)
    profile = os.path.join(ctx.tmpdir, "chromium-profile")
    argv = [
        browser,
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--disable-extensions",
        "--user-data-dir=" + profile,
        "--virtual-time-budget=4000",
        "--dump-dom",
        url,
    ]
    try:
        run = subprocess.run(argv, capture_output=True, text=True,
                             timeout=15)
    except subprocess.TimeoutExpired:
        raise Skip("headless chromium 15s 内没退出（环境限制）")
    except OSError as exc:
        raise Skip("headless chromium 启动失败: %s" % exc)
    if run.returncode != 0:
        tail = (run.stderr or "").strip().splitlines()[-5:]
        raise Skip("headless chromium 退出码 %s: %s"
                   % (run.returncode, " / ".join(tail)))
    dom = run.stdout or ""
    if not dom.strip():
        raise Skip("headless chromium 没有输出 DOM")
    lower = dom.lower()
    if not any(marker in lower for marker in ("air-login", "登录", "login")):
        tail = (run.stderr or "").strip().splitlines()[-8:]
        raise Fail("headless DOM 没有登录页特征（air-login/登录/login），"
                   "DOM %d 字节: %r；stderr 尾部: %s"
                   % (len(dom), clip(dom, 200), " / ".join(tail)))
    if 'id="app"' not in dom:
        raise Fail("headless DOM 缺少 id=\"app\"（%d 字节）: %r"
                   % (len(dom), clip(dom, 200)))


# =====================================================================
# Runner
# =====================================================================


class Case:
    def __init__(self, name, fn, needs=()):
        self.name = name
        self.fn = fn
        self.needs = tuple(needs)


def build_cases():
    return [
        Case("version", case_version),
        Case("check", case_check),
        Case("liveness", case_liveness),
        Case("healthz", case_healthz),
        Case("bootstrap", case_bootstrap),
        Case("login-bad", case_login_bad),
        Case("login-ok", case_login_ok),
        Case("admin-create-user", case_admin_create_user, needs=("login-ok",)),
        Case("admin-create-key", case_admin_create_key,
             needs=("admin-create-user",)),
        Case("mcp-tools-list", case_mcp_tools_list, needs=("login-ok",)),
        Case("mcp-call-list", case_mcp_call_list, needs=("mcp-tools-list",)),
        Case("mcp-unknown-op", case_mcp_unknown_op, needs=("mcp-tools-list",)),
        Case("chat-nonstream", case_chat_nonstream,
             needs=("admin-create-key",)),
        Case("chat-stream", case_chat_stream, needs=("chat-nonstream",)),
        Case("failover", case_failover, needs=("chat-nonstream",)),
        Case("neg-404", case_neg_404),
        Case("web-ui", case_web_ui),
        Case("web-ui-browser", case_web_ui_browser, needs=("web-ui",)),
        Case("neg-401", case_neg_401, needs=("chat-nonstream",)),
        Case("neg-413", case_neg_413, needs=("chat-nonstream",)),
        Case("cluster-two-nodes", case_cluster_two_nodes),
    ]


def execute_case(ctx, case):
    """在独立线程里跑一个用例：卡死也只会被丢弃，不会拖住 runner。"""
    ctx.begin_case()
    outcome = {"state": None, "msg": "", "trace": ""}

    def body():
        try:
            case.fn(ctx)
            outcome["state"] = "PASS"
        except Skip as exc:
            outcome["state"], outcome["msg"] = "SKIP", str(exc)
        except Fail as exc:
            outcome["state"], outcome["msg"] = "FAIL", str(exc)
        except Exception as exc:  # 用例自己的 bug 也只算这个用例失败
            outcome["state"] = "FAIL"
            outcome["msg"] = "用例异常 %s: %s" % (type(exc).__name__, exc)
            outcome["trace"] = traceback.format_exc()

    started = time.time()
    worker = threading.Thread(target=body, daemon=True)
    worker.start()
    worker.join(PER_CASE_TIMEOUT)
    elapsed = time.time() - started
    if outcome["state"] is None:
        return "FAIL", ("用例超过 %.0fs 未结束（已放弃等待，可能卡在 IO）"
                        % PER_CASE_TIMEOUT), elapsed, ctx.diagnostics()
    diag = ""
    if outcome["state"] == "FAIL":
        diag = ctx.diagnostics()
        if outcome["trace"]:
            diag = outcome["trace"] + ("\n" + diag if diag else "")
    return outcome["state"], outcome["msg"], elapsed, diag


def run_cases(ctx, cases):
    states = {}
    passed = failed = skipped = 0
    run_started = time.time()
    for case in cases:
        if time.time() - run_started > TOTAL_TIMEOUT:
            state, msg, elapsed, diag = (
                "FAIL", "整体超过 %.0fs，后续用例不再执行" % TOTAL_TIMEOUT,
                0.0, "",
            )
        else:
            lacking = [name for name in case.needs
                       if states.get(name) != "PASS"]
            if lacking:
                state, msg, elapsed, diag = (
                    "SKIP", "依赖未通过: %s" % "、".join(lacking), 0.0, "",
                )
            else:
                state, msg, elapsed, diag = execute_case(ctx, case)
        states[case.name] = state
        if state == "PASS":
            passed += 1
            suffix = " (%.2fs)" % elapsed if ctx.verbose else ""
            print("PASS: %s%s" % (case.name, suffix))
        elif state == "SKIP":
            skipped += 1
            print("SKIP: %s — %s" % (case.name, msg))
        else:
            failed += 1
            print("FAIL: %s — %s" % (case.name, msg))
            if diag:
                for line in diag.splitlines():
                    print("    " + line)
    return passed, failed, skipped


def install_signal_handlers():
    """被 SIGTERM/SIGHUP 打断也要走 finally 清理，别把子进程留在机器上。"""
    def on_signal(signum, frame):
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGHUP):
        try:
            signal.signal(sig, on_signal)
        except (ValueError, OSError):
            pass  # 非主线程 / 平台不支持时忽略


def build_parser():
    parser = argparse.ArgumentParser(
        description="airouter 端到端测试（三态 PASS/FAIL/SKIP）"
    )
    parser.add_argument("-v", "--verbose", action="store_true",
                        help="打印用例耗时与流式细节")
    parser.add_argument("--require-all", action="store_true",
                        help="SKIP 也算失败（全功能验收时用）")
    parser.add_argument("--port-base", type=int, default=18700,
                        help="从哪个端口开始找空闲端口（默认 18700）")
    parser.add_argument("--bin", default=os.environ.get("AIR_E2E_BIN",
                                                       "build/airouter"),
                        help="被测二进制（也可用 AIR_E2E_BIN 覆盖）")
    parser.add_argument("--keep", action="store_true",
                        help="保留临时目录并打印路径（排障用）")
    return parser


def main(argv):
    args = build_parser().parse_args(argv)
    install_signal_handlers()
    binary = os.path.abspath(args.bin)
    if not os.path.isfile(binary):
        print("FAIL: 找不到 %s（先 make debug）" % binary)
        return 1
    print("airouter e2e: bin=%s" % binary)

    ctx = Ctx(binary, args)
    print("airouter e2e: tmpdir=%s" % ctx.tmpdir)
    passed = failed = skipped = 0
    problems = []
    try:
        try:
            ctx.start_node("node1")
        except Fail as exc:
            print("FAIL: 节点启动 — %s" % exc)
            failed += 1
        else:
            passed, failed, skipped = run_cases(ctx, build_cases())
    finally:
        problems = ctx.cleanup()
    for problem in problems:
        print("FAIL: %s" % problem)
        failed += 1

    if args.keep:
        print("保留 tmpdir: %s" % ctx.tmpdir)
    print("PASS %d / FAIL %d / SKIP %d" % (passed, failed, skipped))
    if args.require_all and skipped:
        print("--require-all：SKIP 也算失败（%d 个）" % skipped)
        return 1
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
