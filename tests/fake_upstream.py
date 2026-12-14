#!/usr/bin/env python3
"""可编程假上游（OpenAI / Anthropic 兼容），e2e 专用，只用 Python 标准库。

为什么是独立进程而不是 e2e 里的线程：
  - 故障转移、流式透传需要「真网络对端」：只有真 socket 才能验证 keep-alive、
    chunked 与「逐块到达」，线程内 mock 做不到；
  - `--port 0` 让内核分配端口，启动后在 stdout 打印 `LISTEN <port>`，e2e 读
    这一行即可，不会和机器上已有服务抢端口。

模式（`--mode`）：
  ok          正常 200
  fail-first  前 `--fail-count` 次 503，之后 200（测故障转移）
  429         恒 429 + `Retry-After: 1`
  slow        回包前 sleep（`--latency-ms`，缺省 500ms）
  sse         强制 `/v1/chat/completions` 返回 SSE（不看请求里的 stream）

`--record FILE` 每请求追加一行 JSON：method/path/headers/auth/body_len/time。
e2e 用它断言「网关给上游发了哪些头、有没有重复 Content-Length、有没有把
客户端 key 泄漏给上游」。

不做：不校验鉴权（只记录）、不模拟计费与工具调用、不实现 TLS、不做
pipelining（keep-alive 单连接串行请求是支持的）。
"""

import argparse
import json
import os
import random
import signal
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

# 假上游固定应答；e2e 用同一份常量做断言，任何一边改了都会立刻暴露。
CONTENT = "hello from fake upstream"
USAGE = {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18}
MODELS = ["e2e-model", "e2e-failover", "gpt-4o"]
SSE_CHUNK_SLEEP = (0.005, 0.020)  # 每条 data 之后睡 5–20ms：能测到真流式


def error_body(message, etype, code):
    """OpenAI 形状的错误体（网关的错误映射会读 type/code）。"""
    return {
        "error": {
            "message": message,
            "type": etype,
            "param": None,
            "code": code,
        }
    }


class FakeServer(ThreadingHTTPServer):
    """每进程一份计数（fail-first 用），线程之间用锁串行。"""

    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, handler, args):
        super().__init__(addr, handler)
        self.args = args
        self.record_lock = threading.Lock()
        self.call_lock = threading.Lock()
        self.calls = 0

    def next_call(self):
        with self.call_lock:
            self.calls += 1
            return self.calls


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "fake-upstream/1.0"
    # SSE 的小包必须立刻发出去，不能被 Nagle 攒起来
    disable_nagle_algorithm = True

    def log_message(self, fmt, *args):
        """默认会把每个请求打到 stderr；e2e 只看 record 文件，这里保持安静。"""
        pass

    # ---- HTTP 入口 ----

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")

    def _handle(self, method):
        path = urlsplit(self.path).path
        body = self._read_body() if method == "POST" else b""
        self._record(method, body)
        gate = self._gate(self.server.next_call())
        if gate is not None:
            try:
                return gate()
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                return
        self._delay()
        try:
            if method == "GET" and path == "/v1/models":
                return self._json(200, {
                    "object": "list",
                    "data": [
                        {"id": name, "object": "model",
                         "created": 1734000000, "owned_by": "fake-upstream"}
                        for name in MODELS
                    ],
                })
            if method == "GET" and path == "/healthz":
                return self._json(200, {"ok": True})
            if method == "POST" and path == "/v1/chat/completions":
                return self._chat(body)
            if method == "POST" and path == "/v1/responses":
                return self._responses(body)
            if method == "POST" and path == "/v1/messages":
                return self._anthropic(body)
            return self._json(
                404, error_body("not found", "invalid_request_error", "not_found")
            )
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    # ---- 请求读取 / 记录 ----

    def _read_body(self):
        raw = self.headers.get("Content-Length")
        try:
            n = int(raw) if raw else 0
        except (TypeError, ValueError):
            n = 0
        if n <= 0:
            return b""
        return self.rfile.read(n)

    def _record(self, method, body):
        path = self.server.args.record
        if not path:
            return
        line = json.dumps(
            {
                "time": round(time.time(), 6),
                "time_ms": int(time.time() * 1000),
                "method": method,
                "path": self.path,
                "headers": [[k, v] for k, v in self.headers.items()],
                "auth": self.headers.get("Authorization", ""),
                "body_len": len(body),
            },
            ensure_ascii=False,
        )
        with self.server.record_lock:
            with open(path, "a", encoding="utf-8") as fp:
                fp.write(line + "\n")

    # ---- 模式闸门 ----

    def _gate(self, n):
        mode = self.server.args.mode
        if mode == "fail-first" and n <= self.server.args.fail_count:
            return lambda: self._json(
                503,
                error_body(
                    "upstream unavailable", "upstream_error", "upstream_unavailable"
                ),
            )
        if mode == "429":
            return lambda: self._json(
                429,
                error_body(
                    "rate limited", "rate_limit_error", "too_many_requests"
                ),
                {"Retry-After": "1"},
            )
        return None

    def _delay(self):
        ms = self.server.args.latency_ms
        if ms is None:
            ms = 500 if self.server.args.mode == "slow" else 0
        if ms > 0:
            time.sleep(ms / 1000.0)

    # ---- 响应写出 ----

    def _json(self, status, obj, extra=None):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in (extra or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(data)
        self.wfile.flush()

    def _start_stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        self.wfile.flush()

    def _sse(self, payload):
        data = ("data: %s\n\n" % payload).encode("utf-8")
        frame = ("%x\r\n" % len(data)).encode("ascii") + data + b"\r\n"
        self.wfile.write(frame)
        self.wfile.flush()

    def _end_stream(self):
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

    # ---- 各端点 ----

    def _parse_json(self, body):
        try:
            doc = json.loads(body.decode("utf-8")) if body else {}
        except (ValueError, UnicodeDecodeError):
            doc = {}
        return doc if isinstance(doc, dict) else {}

    def _chat(self, body):
        payload = self._parse_json(body)
        model = payload.get("model") or "fake-model"
        stream = self.server.args.mode == "sse" or bool(payload.get("stream"))
        if stream:
            return self._chat_sse(model)
        return self._json(200, {
            "id": "chatcmpl-e2e",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model,
            "choices": [{
                "index": 0,
                "message": {"role": "assistant", "content": CONTENT},
                "finish_reason": "stop",
            }],
            "usage": dict(USAGE),
        })

    def _chat_sse(self, model):
        pieces = self._pieces(CONTENT, self.server.args.chunks)
        try:
            self._start_stream()
            for index, piece in enumerate(pieces):
                event = {
                    "id": "chatcmpl-e2e",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": model,
                    "choices": [{
                        "index": 0,
                        "delta": {"content": piece},
                        "finish_reason": (
                            "stop" if index == len(pieces) - 1 else None
                        ),
                    }],
                }
                self._sse(json.dumps(event, ensure_ascii=False))
                time.sleep(random.uniform(*SSE_CHUNK_SLEEP))
            self._sse("[DONE]")
            self._end_stream()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _responses(self, body):
        payload = self._parse_json(body)
        model = payload.get("model") or "fake-model"
        stream = self.server.args.mode == "sse" or bool(payload.get("stream"))
        obj = {
            "id": "resp_e2e",
            "object": "response",
            "created_at": int(time.time()),
            "status": "completed",
            "model": model,
            "output": [{
                "type": "message",
                "id": "msg_e2e",
                "role": "assistant",
                "status": "completed",
                "content": [{
                    "type": "output_text",
                    "text": CONTENT,
                    "annotations": [],
                }],
            }],
            "usage": {
                "input_tokens": USAGE["prompt_tokens"],
                "output_tokens": USAGE["completion_tokens"],
                "total_tokens": USAGE["total_tokens"],
            },
        }
        if not stream:
            return self._json(200, obj)
        pieces = self._pieces(CONTENT, self.server.args.chunks)
        base = {"type": "response.output_text.delta", "response_id": "resp_e2e"}
        try:
            self._start_stream()
            self._sse(json.dumps({"type": "response.created",
                                  "response_id": "resp_e2e"},
                                 ensure_ascii=False))
            for piece in pieces:
                event = dict(base)
                event["delta"] = piece
                self._sse(json.dumps(event, ensure_ascii=False))
                time.sleep(random.uniform(*SSE_CHUNK_SLEEP))
            self._sse(json.dumps({"type": "response.completed",
                                  "response_id": "resp_e2e"},
                                 ensure_ascii=False))
            self._sse("[DONE]")
            self._end_stream()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True

    def _anthropic(self, body):
        payload = self._parse_json(body)
        return self._json(200, {
            "id": "msg_e2e",
            "type": "message",
            "role": "assistant",
            "model": payload.get("model") or "fake-model",
            "content": [{"type": "text", "text": CONTENT}],
            "stop_reason": "end_turn",
            "usage": {
                "input_tokens": USAGE["prompt_tokens"],
                "output_tokens": USAGE["completion_tokens"],
            },
        })

    @staticmethod
    def _pieces(text, count):
        """把 text 均分成 count 段（不足补空串），保证 SSE 事件数可预期。"""
        count = max(1, int(count or 1))
        step = max(1, (len(text) + count - 1) // count)
        pieces = [text[i:i + step] for i in range(0, len(text), step)]
        while len(pieces) < count:
            pieces.append("")
        return pieces[:count]


def build_parser():
    parser = argparse.ArgumentParser(
        description="可编程假上游（OpenAI/Anthropic 兼容，e2e 专用）"
    )
    parser.add_argument("--port", type=int, default=0,
                        help="0 = 让内核分配，并在 stdout 打印 LISTEN <port>")
    parser.add_argument(
        "--mode",
        choices=["ok", "fail-first", "429", "slow", "sse"],
        default="ok",
        help="应答模式（见文件头注释）",
    )
    parser.add_argument("--latency-ms", type=int, default=None,
                        help="回包前 sleep 的毫秒数（slow 模式缺省 500）")
    parser.add_argument("--chunks", type=int, default=3,
                        help="SSE 的 data 事件条数（不含 [DONE]）")
    parser.add_argument("--fail-count", type=int, default=2,
                        help="fail-first 模式前多少次返回 503")
    parser.add_argument("--record", default=None,
                        help="每请求追加一行 JSON 的文件")
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    if args.chunks < 1:
        print("fake_upstream: --chunks 必须 >= 1", file=sys.stderr)
        return 2
    try:
        server = FakeServer(("127.0.0.1", args.port), Handler, args)
    except OSError as exc:
        print(
            "fake_upstream: 绑定 127.0.0.1:%d 失败: %s" % (args.port, exc),
            file=sys.stderr,
        )
        return 1
    port = server.server_address[1]
    print("LISTEN %d" % port, flush=True)

    stopping = {"flag": False}

    def on_signal(signum, frame):
        # serve_forever 里不能直接调 shutdown（会自锁），交给另一个线程
        if stopping["flag"]:
            return
        stopping["flag"] = True
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, on_signal)
    signal.signal(signal.SIGINT, on_signal)
    try:
        server.serve_forever(poll_interval=0.05)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
