#!/usr/bin/env python3
"""airouter 代码硬指标检查（AGENTS.md §1）。只做机械判据，不做风格审查。

检查项（逐文件）：
  - 文件 ≤ 1200 行
  - 函数 ≤ 80 行（从签名首行到配对的 '}'；签名可以跨行，函数之间靠空行分隔）
  - 行宽 ≤ 88 个 Unicode 码点
  - 禁止制表符
  - 禁止内联汇编：`__asm__`、`asm(`、`__asm`

为什么先剥注释和字符串再数花括号：注释里写 `{` 合法，JSON 字面量
（`"{\\"ok\\":true}"`）里的花括号不该影响函数边界。行数保持一一对应，
所以报出来的行号仍然是源文件的行号。

用法：
  python3 scripts/lint.py             # 默认扫 src/
  python3 scripts/lint.py src/air/x.c6 tests/foo.c6
退出码：有违规 1，全过 0。
"""

import re
import sys
from pathlib import Path

MAX_FILE_LINES = 1200
MAX_FUNC_LINES = 80
MAX_COLS = 88

BANNED = [
    (re.compile(r"__asm__"), "禁止内联汇编 __asm__（release 必须过 C99 后端）"),
    (re.compile(r"(?<![\w])asm\s*\("), "禁止 asm(...)（release 必须过 C99 后端）"),
    (re.compile(r"(?<![\w])__asm(?!__)"), "禁止 __asm（release 必须过 C99 后端）"),
]

NOT_A_FUNC = re.compile(
    r"^(if|for|while|switch|return|else|do|struct|union|enum|typedef|"
    r"interface|test|sizeof|static\s+const|#)\b"
)


def strip_comments_and_strings(text):
    """把注释与字符串/字符字面量的内容删掉，保留行结构。"""
    out = []
    in_block = False
    for line in text.split("\n"):
        res = []
        i = 0
        n = len(line)
        while i < n:
            if in_block:
                j = line.find("*/", i)
                if j < 0:
                    i = n
                else:
                    in_block = False
                    i = j + 2
                continue
            c = line[i]
            if c == "/" and i + 1 < n and line[i + 1] == "/":
                break
            if c == "/" and i + 1 < n and line[i + 1] == "*":
                in_block = True
                i += 2
                continue
            if c in ("'", '"'):
                quote = c
                i += 1
                while i < n:
                    if line[i] == "\\":
                        i += 2
                        continue
                    if line[i] == quote:
                        i += 1
                        break
                    i += 1
                res.append(quote + quote)
                continue
            res.append(c)
            i += 1
        out.append("".join(res))
    return out


def brace_delta(line):
    return line.count("{") - line.count("}")


def check_file(path):
    problems = []
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return [(0, "读不了文件: %s" % exc)]
    raw_lines = text.split("\n")
    if raw_lines and raw_lines[-1] == "":
        raw_lines.pop()
    if len(raw_lines) > MAX_FILE_LINES:
        problems.append(
            (0, "文件 %d 行，超过上限 %d" % (len(raw_lines), MAX_FILE_LINES))
        )
    for idx, line in enumerate(raw_lines, 1):
        if "\t" in line:
            problems.append((idx, "禁止制表符（用 4 空格）"))
        width = len(line)
        if width > MAX_COLS:
            problems.append(
                (idx, "行宽 %d > %d 个码点" % (width, MAX_COLS))
            )
        for rx, msg in BANNED:
            if rx.search(line):
                problems.append((idx, msg))
    lines = strip_comments_and_strings(text)
    depth = 0
    i = 0
    while i < len(lines):
        line = lines[i]
        if depth == 0 and line.strip() == "{":
            start = i
            while start > 0:
                prev = lines[start - 1].strip()
                if (prev == "" or prev.endswith(";") or prev.endswith("}")
                        or prev.startswith("#")):
                    break
                start -= 1
            head = lines[start].strip()
            if NOT_A_FUNC.match(head):
                depth += brace_delta(line)
                i += 1
                continue
            d = 0
            end = -1
            for j in range(i, len(lines)):
                d += brace_delta(lines[j])
                if j > i and d == 0:
                    end = j
                    break
            if end < 0:
                problems.append((start + 1, "函数体没有配对的 '}'"))
                break
            length = end - start + 1
            if length > MAX_FUNC_LINES:
                name = head[:40]
                problems.append(
                    (
                        start + 1,
                        "函数 %r 有 %d 行，超过上限 %d"
                        % (name, length, MAX_FUNC_LINES),
                    )
                )
            depth += brace_delta(lines[end])
            i = end + 1
            continue
        depth += brace_delta(line)
        i += 1
    return problems


def iter_files(args):
    if not args:
        args = ["src"]
    for arg in args:
        p = Path(arg)
        if p.is_dir():
            for sub in sorted(p.rglob("*.c6")):
                yield sub
        elif p.suffix == ".c6":
            yield p
        else:
            print("lint: 跳过非 .c6 输入 %s" % p, file=sys.stderr)


def main(argv):
    files = list(iter_files(argv))
    if not files:
        print("lint: 没有找到 .c6 文件", file=sys.stderr)
        return 1
    bad = 0
    for path in files:
        problems = check_file(path)
        for lineno, msg in problems:
            where = "%s:%d" % (path, lineno) if lineno else str(path)
            print("%s: %s" % (where, msg))
            bad += 1
    if bad:
        print(
            "lint: %d 个违规（文件 %d 个）" % (bad, len(files)),
            file=sys.stderr,
        )
        return 1
    print(
        "lint: ok（%d 个文件，文件 ≤%d 行 / 函数 ≤%d 行 / 行宽 ≤%d / 无 tab / 无 asm）"
        % (len(files), MAX_FILE_LINES, MAX_FUNC_LINES, MAX_COLS)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
