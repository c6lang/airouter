# 部署

> 产物是**单文件静态 ELF**（无 `PT_INTERP`、无 `DT_NEEDED`），不需要 libc、
> 不需要运行时依赖。TLS 在 Ingress/LB 终止（原因见 [DESIGN.md](DESIGN.md) §13）。

## 1. 构建

> **工具链必须成对**：`c6c 0.7.x`（源码树 `/home/winger/c6/c6c/build/c6c`）+
> 源码树 `c6c/lib/rt.c6`（v2 运行时）。Makefile 已默认钉死并 `export C6C` /
> `C6C_RT`；`make toolchain` 错配即失败，且是 `debug` / `test` / `release` 的
> 前置。PATH 里的 c6c 0.6.7 走 v1 运行时（每挂起协程一条 OS 线程），实测
> 64 连接 69 线程、c=256 仅 1k rps（见 [BENCH.md](BENCH.md) §4）。
> **双后端同一对工具链**：0.7.0 + v2 下 native 与 C99 后端都支持 async 帧。
> 默认交付与性能门禁走 `make release`（native 0.7.0 + `-O2`，静态 ELF 约
> 2.7 MB）；`make release-c99`（C99 后端经 gcc -O2 编译，构建约 4 分钟、产物
> 约 3.7 MB）作 native 之外的备用/对照路径，两者都写 `build/airouter-release`。

```sh
make toolchain                # 先验工具链：TOOLCHAIN: ok c6c 0.7.0 + rt v2 (epoll)

# debug（c6c native 后端，-g -O1，并行；只作功能调试）
JOBS=$(nproc) make debug      # → build/airouter

# release（c6c native 0.7.0 + -O2 → 静态 ELF；交付与性能门禁都用它）
JOBS=$(nproc) make release    # → build/airouter-release

# 备用/对照（同一对 0.7.x + v2，C99 后端 + gcc；约 4 分钟，产物约 3.7 MB）
JOBS=$(nproc) make release-c99

# 判据
make link-audit               # statically linked / 无 NEEDED / 无 INTERP
make package                  # c6c package → TGZ（pkg_files: bin/airouter）
```

## 2. 首次启动（引导）

Store 为空时启动会**引导**一份 State：创建超管（`--admin-email`，默认
`admin@local`）、随机 32 字节 JWT 密钥、全局口令盐。

```sh
# 口令不给就随机生成并打印到 stderr（只这一次）
./airouter --listen 0.0.0.0:8787 --workers 8 --dir /var/lib/airouter \
           --admin-email admin@example.com --admin-password '16+随机字符'
```

引导之后：

1. 登录拿 JWT：`POST /auth/login`；
2. 用 `/admin/mcp` 的 `api.call` 建供应商、模型、绑定（见 [MCP.md](MCP.md)）；
3. 建用户（`admin.user.create`），把口令线下交给用户；
4. 用户 `POST /auth/login` 拿 JWT 或自建 `sk-air-*` key，开始调 `/v1/*`。

## 3. systemd（单机）

```ini
# /etc/systemd/system/airouter.service
[Unit]
Description=airouter AI gateway
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=airouter
Group=airouter
StateDirectory=airouter
Environment=AIR_LISTEN=0.0.0.0:8787
Environment=AIR_WORKERS=8
Environment=AIR_STORE=file
Environment=AIR_DIR=/var/lib/airouter
Environment=AIR_LOG_LEVEL=info
Environment=AIR_ROLE=leader
ExecStart=/usr/local/bin/airouter
Restart=on-failure
RestartSec=2
# 排空靠 SIGTERM（grace_ms 内处理完在飞请求；AIR_GRACE_MS 默认 30000）
KillSignal=SIGTERM
TimeoutStopSec=45
LimitNOFILE=1048576
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/airouter

[Install]
WantedBy=multi-user.target
```

## 4. Kubernetes（集群）

```yaml
apiVersion: apps/v1
kind: Deployment
metadata: {name: airouter}
spec:
  replicas: 3
  selector: {matchLabels: {app: airouter}}
  template:
    metadata: {labels: {app: airouter}}
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: airouter
          image: registry.example.com/airouter:0.1.0   # FROM scratch + COPY airouter
          args: ["--listen", "0.0.0.0:8787", "--workers", "8",
                 "--store", "redis", "--redis", "redis:6379",
                 "--node-id", "$(POD_NAME)"]
          env:
            - {name: POD_NAME, valueFrom: {fieldRef: {fieldPath: metadata.name}}}
            - {name: AIR_REDIS_PASS, valueFrom: {secretKeyRef: {name: airouter, key: redis-pass}}}
          ports: [{containerPort: 8787}]
          readinessProbe:
            httpGet: {path: /readyz, port: 8787}
            periodSeconds: 3
            failureThreshold: 2
          livenessProbe:
            httpGet: {path: /healthz, port: 8787}
            initialDelaySeconds: 5
            periodSeconds: 10
          resources:
            requests: {cpu: "1", memory: 512Mi}
            limits:   {cpu: "4", memory: 2Gi}
---
apiVersion: v1
kind: Service
metadata: {name: airouter}
spec:
  selector: {app: airouter}
  ports: [{port: 80, targetPort: 8787}]
```

Ingress（TLS 终止 + HTTP/1.1）：

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: airouter
  annotations:
    nginx.ingress.kubernetes.io/proxy-buffering: "off"      # SSE 必须关缓冲
    nginx.ingress.kubernetes.io/proxy-read-timeout: "600"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "600"
spec:
  tls: [{hosts: [ai.example.com], secretName: airouter-tls}]
  rules:
    - host: ai.example.com
      http:
        paths:
          - {path: /, pathType: Prefix, backend: {service: {name: airouter, port: {number: 80}}}}
```

要点：

- **SSE 必须关代理缓冲**（`proxy_buffering off`），否则流式响应会被攒包；
- `proxy-read-timeout` 要 ≥ 上游 `timeout_ms`；
- 滚动升级：新 pod 先过 `/readyz` 才接流量；旧 pod 收 `SIGTERM` 后
  `/readyz` 立刻 503、`terminationGracePeriodSeconds` ≥ 排空窗口（默认 30s，
  可用 `AIR_GRACE_MS` 调，进程在在飞请求跑完或到期后以 0 退出，同时删除
  `<dir>/files/nodes/<node-id>.json` 心跳）；
- 节点角色用 `--role`/`AIR_ROLE` 标（默认 `leader`），可在 `/healthz`、
  `/version` 与心跳文件里看到；共享同一 `<dir>` 的多节点靠不同 `--node-id`
  区分心跳文件；
- 共享 Redis：所有节点同一 `--redis`；`--node-id` 用 Pod 名保证唯一；
- 会话不需要粘滞（JWT 本地验签）；上游连接池是每 pod 的，粘滞只影响
  上游缓存命中率。

## 5. 容器镜像（scratch）

```dockerfile
FROM golang:1.22 AS build
COPY . /src
RUN cd /src && make release     # 或把 CI 产物拷进来
FROM scratch
COPY --from=build /src/build/airouter-release /airouter
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENTRYPOINT ["/airouter"]
```

> 静态 ELF 用 `scratch` 即可；证书链结构校验需要 CA 包（`tls_verify=1`
> 时用），不想带就把 `tls_verify` 保持默认 0 + 配 `pin_sha256`。

## 6. 备份与恢复

- 文件后端：备份 `<dir>/state.json`（原子写，拿到的永远是完整文档）；
- Redis 后端：`air:state` 一个键，`redis-cli --rdb` 或 AOF；
- 恢复：停所有节点 → 写回 state → 启节点（版本号取文档里的 `version`，
  新写入自动 +1）；不需要重启配置，节点轮询即生效。

## 7. 升级

1. 构建新二进制（同版本号也要过 `make test` + `make e2e`）；
2. 灰度一台：替换二进制 → 起进程 → `/readyz` 200 → 打一波请求；
3. 其余节点滚动（K8s 用 `maxUnavailable: 0` + `maxSurge: 1`）；
4. State 文档**向后兼容**：新字段老节点忽略（未知字段容忍），老字段新节点
   有默认值；只有破坏性改字段时才需要停机迁移（见 DESIGN §4 边界）。

## 8. 故障排查

| 现象 | 先看 | 常见原因 |
|---|---|---|
| 启动即退 | stderr | Store 打不开 / State JSON 非法（`--check` 可离线验） |
| `/readyz` 503 | `/metrics` `airouter_state_version` | State 未装载（Store 不可达）或正在排空 |
| 401 全量 | 时钟 | JWT `exp` 大量过期；节点时钟漂移 >60s |
| 502 全量 | `/metrics` `upstream_errors` | 上游不可达 / TLS 套件不支持（看日志 `TLS_SUITE`） |
| 流式被攒包 | Ingress 配置 | `proxy_buffering` 未关 |
| 吞吐掉一半 | `CPU` / `/metrics` inflight | `--workers` 小于核数；或客户端连接数打满 `LimitNOFILE` |
| 集群视图空 | Redis `KEYS air:node:*` | 心跳 TTL 15s，节点没写成功（权限/网络） |
