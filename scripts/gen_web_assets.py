#!/usr/bin/env python3
"""airouter 内嵌 Web 静态资源生成器（仅标准库）。

把 web/ 下的 17 个前端资源按固定清单 gzip(level=9, mtime=0) + base64 编码，
生成 5 个数据模块与 1 个查表/解压模块：
  src/air/web_asset_boot.c6    （grp 0：bootstrap）
  src/air/web_asset_core.c6    （grp 1：index/css/js 核心）
  src/air/web_asset_views1.c6  （grp 2：views 均衡拆分 1/3）
  src/air/web_asset_views2.c6  （grp 3：views 均衡拆分 2/3）
  src/air/web_asset_views3.c6  （grp 4：views 均衡拆分 3/3）
  src/air/web_assets.c6        （表 + 拼接/解码/解压）

为什么按 76 列切成 C 字符串行数组而不是单个大字符串字面量：C99/C6 对单个
字符串字面量长度有实现上限；切行后每行 ≤88 列（AGENTS §1），运行时由
web_assets_load 拼接再 base64 解码 + gzip 解压。

为什么 views 固定拆 3 个模块：真实 views 资源 base64 合计约 1445 行，加上
三组访问器会超过 lint 的 1200 行上限；按各资源 base64 行数做 LPT 均衡分到
3 个模块，每个约 480 行 + 访问器，稳定留出余量。

用法：
  python3 scripts/gen_web_assets.py
  python3 scripts/gen_web_assets.py --web-dir web --out-dir src/air
  python3 scripts/gen_web_assets.py --check   # 只校验生成物是否最新
"""

import argparse
import base64
import gzip
import sys
from pathlib import Path

HEADER = (
    "/* 自动生成：勿手改，改 web/ 后运行 make web-assets"
    "（scripts/gen_web_assets.py） */"
)

MAX_LINES = 1200
MAX_COLS = 88
B64_COLS = 76

# 顺序即资源 id（web_assets.c6 的 web_tab 按同一顺序生成）。
# (URL 路径, web/ 下相对路径, Content-Type, 原始组号 0=boot 1=core 2=views)
ASSETS = [
    ("/ui/vendor/bootstrap.min.css", "vendor/bootstrap.min.css",
     "text/css; charset=utf-8", 0),
    ("/ui/vendor/bootstrap.bundle.min.js", "vendor/bootstrap.bundle.min.js",
     "text/javascript; charset=utf-8", 0),
    ("/ui/", "index.html", "text/html; charset=utf-8", 1),
    ("/ui/css/app.css", "css/app.css", "text/css; charset=utf-8", 1),
    ("/ui/js/dom.js", "js/dom.js", "text/javascript; charset=utf-8", 1),
    ("/ui/js/api.js", "js/api.js", "text/javascript; charset=utf-8", 1),
    ("/ui/js/app.js", "js/app.js", "text/javascript; charset=utf-8", 1),
    ("/ui/css/user.css", "css/user.css", "text/css; charset=utf-8", 2),
    ("/ui/css/playground.css", "css/playground.css",
     "text/css; charset=utf-8", 2),
    ("/ui/css/admin.css", "css/admin.css", "text/css; charset=utf-8", 2),
    ("/ui/css/explorer.css", "css/explorer.css",
     "text/css; charset=utf-8", 2),
    ("/ui/js/views-auth.js", "js/views-auth.js",
     "text/javascript; charset=utf-8", 2),
    ("/ui/js/views-dashboard.js", "js/views-dashboard.js",
     "text/javascript; charset=utf-8", 2),
    ("/ui/js/views-user.js", "js/views-user.js",
     "text/javascript; charset=utf-8", 2),
    ("/ui/js/views-playground.js", "js/views-playground.js",
     "text/javascript; charset=utf-8", 2),
    ("/ui/js/views-admin.js", "js/views-admin.js",
     "text/javascript; charset=utf-8", 2),
    ("/ui/js/views-explorer.js", "js/views-explorer.js",
     "text/javascript; charset=utf-8", 2),
]

# 固定模块布局：(模块后缀, 最终 grp, 函数前缀, 原始组号)
# 0 boot / 1 core / 2..4 views1..3
MODULE_LAYOUT = [
    ("boot", 0, "boot", 0),
    ("core", 1, "core", 1),
    ("views1", 2, "views1", 2),
    ("views2", 3, "views2", 2),
    ("views3", 4, "views3", 2),
]


def fail(msg):
    print("gen_web_assets: 错误：%s" % msg, file=sys.stderr)
    sys.exit(1)


def c_str(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def b64_lines(raw):
    gz = gzip.compress(raw, compresslevel=9, mtime=0)
    b64 = base64.b64encode(gz).decode("ascii")
    return [b64[i:i + B64_COLS] for i in range(0, len(b64), B64_COLS)]


def load_sources(web_dir):
    """读全部 17 个源文件；任何一个缺失/为空都整体失败（不写半成品）。"""
    out = []
    errors = []
    for idx, (url, rel, ctype, grp0) in enumerate(ASSETS):
        path = web_dir / rel
        try:
            raw = path.read_bytes()
        except OSError as exc:
            errors.append(
                "缺少或读不了源文件 %s（资源 %d %s）: %s"
                % (path, idx, url, exc)
            )
            continue
        if len(raw) == 0:
            errors.append(
                "源文件为空 %s（资源 %d %s）" % (path, idx, url)
            )
            continue
        out.append({
            "id": idx,
            "url": url,
            "rel": rel,
            "ctype": ctype,
            "grp0": grp0,
            "raw": raw,
            "lines": b64_lines(raw),
        })
    if errors:
        for msg in errors:
            print("gen_web_assets: 错误：%s" % msg, file=sys.stderr)
        sys.exit(1)
    return out


def plan_modules(entries):
    """把资源分配到固定 5 个数据模块。

    boot/core 按原始组直接归属；views 的 10 个资源按 base64 行数做 LPT
    （大文件先放当前最轻的桶）均衡分到 views1/2/3，避免任一模块超 1200 行。
    """
    views = [e for e in entries if e["grp0"] == 2]
    bins = [[], [], []]
    loads = [0, 0, 0]
    for e in sorted(views, key=lambda x: (-len(x["lines"]), x["id"])):
        b = min(range(3), key=lambda k: (loads[k], k))
        bins[b].append(e)
        loads[b] += len(e["lines"])
    modules = []
    for suffix, grp, prefix, grp0 in MODULE_LAYOUT:
        if grp0 < 2:
            sub = [e for e in entries if e["grp0"] == grp0]
        else:
            sub = sorted(bins[grp - 2], key=lambda x: x["id"])
        for e in sub:
            e["grp"] = grp
            e["mod"] = suffix
        modules.append((suffix, grp, prefix, sub))
    return modules


def gen_data_module(suffix, prefix, entries):
    # 函数名带组前缀：c6c 在单 TU 文本导入与工程链接时都会把跨模块同名函数
    # 判成重复定义（模块限定名在单 TU 下只是装饰），数据模块之间不能同名。
    out = [
        HEADER,
        "#include <string.h>",
        "module air.web_asset_%s;" % suffix,
        "import std.core.types;",
        "",
    ]
    for e in entries:
        idx = e["id"]
        out.append("static char *web_a%d_lines[] = {" % idx)
        lines = e["lines"]
        for j, line in enumerate(lines):
            comma = "," if j + 1 < len(lines) else ""
            out.append('    "%s"%s' % (line, comma))
        out.append("};")
        out.append("")
    out.append("int %s_raw_len(int a)" % prefix)
    out.append("{")
    out.append("    switch (a) {")
    for e in entries:
        out.append("    case %d: return %d;" % (e["id"], len(e["raw"])))
    out.append("    default: return -1;")
    out.append("    }")
    out.append("}")
    out.append("")
    out.append("int %s_count(int a)" % prefix)
    out.append("{")
    out.append("    switch (a) {")
    for e in entries:
        idx = e["id"]
        out.append(
            "    case %d: return (int)(sizeof web_a%d_lines"
            " / sizeof web_a%d_lines[0]);" % (idx, idx, idx)
        )
    out.append("    default: return 0;")
    out.append("    }")
    out.append("}")
    out.append("")
    out.append("char[:] %s_chunk(int a, int i)" % prefix)
    out.append("{")
    out.append("    char *p = 0;")
    out.append("")
    out.append("    switch (a) {")
    for e in entries:
        idx = e["id"]
        out.append("    case %d:" % idx)
        out.append(
            "        if (i >= 0 && i < (int)(sizeof web_a%d_lines"
            " / sizeof web_a%d_lines[0]))" % (idx, idx)
        )
        out.append("            p = web_a%d_lines[i];" % idx)
        out.append("        break;")
    out.append("    default:")
    out.append("        break;")
    out.append("    }")
    out.append("    if (!p)")
    out.append("        return (char[:]){ (char *)0, 0 };")
    out.append("    return (char[:]){ p, (int)strlen(p) };")
    out.append("}")
    return "\n".join(out) + "\n"


def gen_assets_module(entries):
    out = [
        HEADER,
        "#include <stdlib.h>",
        "#include <string.h>",
        "",
        "module air.web_assets;",
        "import air.web_asset_boot;",
        "import air.web_asset_core;",
        "import air.web_asset_views1;",
        "import air.web_asset_views2;",
        "import air.web_asset_views3;",
        "import std.core.types;",
        "import std.encoding.base64;",
        "import std.encoding.gzip;",
        "",
        "/* 槽号由 errbase.def 钉在 0x6116 */",
        "enum Error {",
        "    OK = 0, INVAL = 1, NOMEM = 2, NOTFOUND = 3, DENIED = 4,",
        "    CONFLICT = 5, UNSUP = 6, IO = 7, PARSE = 8, LIMIT = 9,",
        "    EXPIRED = 10, STATE = 11",
        "};",
        "",
        "/* 内嵌静态资源表：grp 选择数据模块（0 boot / 1 core / 2..4 views1..3），",
        " * idx 是全局资源 id（与 web_aN_lines 的 N 一致），raw_len 是解压",
        " * 后字节数。路径/类型长度在生成期算死，查表零分配。 */",
        "struct WebAsset {",
        "    char *path;",
        "    int path_len;",
        "    char *ctype;",
        "    int ctype_len;",
        "    int grp;",
        "    int idx;",
        "    int raw_len;",
        "};",
        "",
        "static struct WebAsset web_tab[] = {",
    ]
    for e in entries:
        out.append(
            "    { %s, %d," % (c_str(e["url"]),
                             len(e["url"].encode("utf-8")))
        )
        out.append(
            "      %s, %d, %d, %d, %d },"
            % (
                c_str(e["ctype"]),
                len(e["ctype"].encode("utf-8")),
                e["grp"],
                e["id"],
                len(e["raw"]),
            )
        )
    out.append("};")
    out.append("")
    out.extend([
        "int web_assets_n(void)",
        "{",
        "    return (int)(sizeof web_tab / sizeof web_tab[0]);",
        "}",
        "",
        "char[:] web_assets_path(int id)",
        "{",
        "    if (id < 0 || id >= web_assets_n())",
        "        return (char[:]){ (char *)0, 0 };",
        "    return (char[:]){ web_tab[id].path, web_tab[id].path_len };",
        "}",
        "",
        "char[:] web_assets_ctype(int id)",
        "{",
        "    if (id < 0 || id >= web_assets_n())",
        "        return (char[:]){ (char *)0, 0 };",
        "    return (char[:]){ web_tab[id].ctype, web_tab[id].ctype_len };",
        "}",
        "",
        "/* 按全局资源 id 分派到对应数据模块（每个 id 只属于一个模块） */",
        "static int web_chunk_count(int id)",
        "{",
        "    switch (id) {",
    ])
    for e in entries:
        prefix = e["mod"]
        out.append("    case %d: return air.web_asset_%s.%s_count(id);"
                   % (e["id"], prefix, prefix))
    out.extend([
        "    default: return 0;",
        "    }",
        "}",
        "",
        "static char[:] web_chunk(int id, int i)",
        "{",
        "    switch (id) {",
    ])
    for e in entries:
        prefix = e["mod"]
        out.append("    case %d: return air.web_asset_%s.%s_chunk(id, i);"
                   % (e["id"], prefix, prefix))
    out.extend([
        "    default: return (char[:]){ (char *)0, 0 };",
        "    }",
        "}",
        "",
        "/* 拼接 base64 → 解码 → gzip 解压 → 校验长度。成功 *out 归调用方 free；",
        " * 任一步失败释放全部中间缓冲并返回 -1（不留半截输出）。 */",
        "int web_assets_load(int id, char **out, int *len)",
        "{",
        "    struct WebAsset *e = 0;",
        "    int n = 0;",
        "    int i = 0;",
        "    int total = 0;",
        "    int off = 0;",
        "    int m = 0;",
        "    int got = 0;",
        "    char *b64 = 0;",
        "    char *dec = 0;",
        "    char *raw = 0;",
        "",
        "    if (!out || !len)",
        "        return -1;",
        "    *out = 0;",
        "    *len = 0;",
        "    if (id < 0 || id >= web_assets_n())",
        "        return -1;",
        "    e = &web_tab[id];",
        "    n = web_chunk_count(id);",
        "    if (n <= 0)",
        "        return -1;",
        "    for (i = 0; i < n; i++) {",
        "        char[:] ch = web_chunk(id, i);",
        "        if (ch.len <= 0 || !ch.data)",
        "            return -1;",
        "        total += ch.len;",
        "    }",
        "    b64 = (char *)malloc((usize)total + 1);",
        "    if (!b64)",
        "        return -1;",
        "    for (i = 0; i < n; i++) {",
        "        char[:] ch = web_chunk(id, i);",
        "        memcpy(b64 + off, ch.data, (usize)ch.len);",
        "        off += ch.len;",
        "    }",
        "    b64[total] = 0;",
        "    dec = (char *)malloc((usize)total + 1);",
        "    if (!dec) {",
        "        free(b64);",
        "        return -1;",
        "    }",
        "    m = std.encoding.base64.b64_decode((char[:]){ b64, total },",
        "                                       dec, total);",
        "    free(b64);",
        "    if (m < 0) {",
        "        free(dec);",
        "        return -1;",
        "    }",
        "    raw = (char *)malloc((usize)e->raw_len + 1);",
        "    if (!raw) {",
        "        free(dec);",
        "        return -1;",
        "    }",
        "    got = std.encoding.gzip.gzip_decompress(dec, m, raw, e->raw_len);",
        "    free(dec);",
        "    if (got != e->raw_len) {",
        "        free(raw);",
        "        return -1;",
        "    }",
        "    raw[got] = 0;",
        "    *out = raw;",
        "    *len = got;",
        "    return 0;",
        "}",
    ])
    return "\n".join(out) + "\n"


def check_generated(name, text):
    if not text.endswith("\n"):
        text += "\n"
    lines = text[:-1].split("\n")
    if len(lines) > MAX_LINES:
        fail("生成文件 %s 有 %d 行，超过上限 %d"
             % (name, len(lines), MAX_LINES))
    for i, line in enumerate(lines, 1):
        if "\t" in line:
            fail("生成文件 %s:%d 含制表符" % (name, i))
        if len(line) > MAX_COLS:
            fail("生成文件 %s:%d 行宽 %d > %d：%s"
                 % (name, i, len(line), MAX_COLS, line[:40]))
    return text


def main(argv):
    ap = argparse.ArgumentParser(
        description="生成 airouter 内嵌 Web 静态资源 C6 模块"
    )
    ap.add_argument("--web-dir", default="web", help="前端资源目录（默认 web）")
    ap.add_argument("--out-dir", default="src/air",
                    help="生成 C6 文件输出目录（默认 src/air）")
    ap.add_argument("--check", action="store_true",
                    help="只比较生成物与磁盘是否一致，不写文件")
    args = ap.parse_args(argv)
    web_dir = Path(args.web_dir)
    out_dir = Path(args.out_dir)
    entries = load_sources(web_dir)
    modules = plan_modules(entries)
    files = {}
    for suffix, grp, prefix, sub in modules:
        fname = "web_asset_%s.c6" % suffix
        files[fname] = check_generated(
            fname, gen_data_module(suffix, prefix, sub)
        )
    files["web_assets.c6"] = check_generated(
        "web_assets.c6", gen_assets_module(entries)
    )
    if args.check:
        bad = []
        for fname, text in files.items():
            path = out_dir / fname
            try:
                cur = path.read_bytes()
            except OSError:
                bad.append(path)
                continue
            if cur != text.encode("utf-8"):
                bad.append(path)
        expected = set(files)
        for path in sorted(out_dir.glob("web_asset_*.c6")):
            if path.name not in expected:
                bad.append(path)
        if bad:
            for path in bad:
                print("gen_web_assets: 不一致：%s" % path, file=sys.stderr)
            print("gen_web_assets: 请运行 make web-assets 重新生成",
                  file=sys.stderr)
            return 1
        print("gen_web_assets: check ok（%d 个资源，%d 个生成文件一致）"
              % (len(entries), len(files)))
        return 0
    out_dir.mkdir(parents=True, exist_ok=True)
    for path in sorted(out_dir.glob("web_asset_*.c6")):
        if path.name not in files:
            path.unlink()
    for fname, text in files.items():
        (out_dir / fname).write_bytes(text.encode("utf-8"))
    total_raw = sum(len(e["raw"]) for e in entries)
    total_b64 = sum(sum(len(line) for line in e["lines"]) for e in entries)
    print("gen_web_assets: %d 个资源 → %d 个生成文件"
          "（raw %d 字节，base64 %d 字符）"
          % (len(entries), len(files), total_raw, total_b64))
    for fname in sorted(files):
        nlines = len(files[fname].rstrip("\n").split("\n"))
        print("  %s: %d 行" % (out_dir / fname, nlines))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
