# bench —— 基准（M10）

M0 还没有基准。`make bench` 现在会**显式失败**并打印这条信息，免得 CI 把
「没有性能门禁」误读成「性能没退化」。

进 M10 时这里放：

- `bench/echo.c6`：最小 HTTP echo 服务端，给压测工具当靶子
- `bench/load.py`：并发连接 / 长连接 / SSE 三种负载的 QPS 与 p99 延迟
- `bench/alloc.c6`：请求路径的一次分配字节数（目标：0 次 `malloc`）
- 门禁口径：单核 QPS、p99、每请求分配字节数、RSS 上限

压测口径与基线数值写进 `docs/DESIGN.md` 的「性能」一节，别散落在提交信息里。
