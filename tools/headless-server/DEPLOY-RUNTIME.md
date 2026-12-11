# Headless Server — 服务器运行说明（预构建 bundle 版）

这个压缩包是为**小机器（例如 1C1G）**准备的：所有编译（typia tsc + esbuild）已经在本地完成，
服务器上只做一个「复制 bundle」的镜像构建，几秒即可完成，不跑 npm ci / tsc / esbuild。

## 压缩包内容

```text
headless-runtime/
├── .headless-server.cjs              # 自包含 bundle（不需要 node_modules）
├── Dockerfile.headless.runtime       # 只有 COPY，没有构建阶段
├── docker-compose.headless-runtime.yml
├── headless.env.example              # 环境变量模板（无机密）
└── DEPLOY-RUNTIME.md                 # 本文件
```

不包含数据库、cursor、真实凭据或源码。

## 前置条件

- 服务器已安装 Docker + Docker Compose v2（`docker compose` 命令）。
- 服务器能访问 Docker Hub 拉取 `node:22-bookworm-slim`，以及 apt 源安装
  `tzdata` / `ca-certificates` / `tini` 三个小包（仅首次构建时）。
- 若服务器无外网：先在能上网的机器上 `docker pull node:22-bookworm-slim` 后
  `docker save` 传到服务器 `docker load`，并把 apt 三个包预装或配好本地源。

## 步骤

1. 解压（在服务器的目标目录）：

```bash
tar -xzf headless-runtime-bundle.tar.gz
cd headless-runtime
```

2. 准备环境变量（文件名必须是 `headless.env`，与 compose 一致）：

```bash
cp headless.env.example headless.env
chmod 600 headless.env
# 编辑 headless.env，填入：
#   SP_HEADLESS_TOKEN=<强随机 token>
#   SP_SUPERSYNC_ACCESS_TOKEN=<你的 SuperSync access token>
#   SP_SUPERSYNC_ENCRYPTION_KEY=<你的 E2EE 密码>
# 自托管 SuperSync 再填 SP_SUPERSYNC_BASE_URL（不带 /api）。
```

不要设置 `SP_SUPERSYNC_CLIENT_ID`，除非你在恢复一个已知的 headless 实例身份。

3. 构建并启动（这里只 COPY bundle，不编译）：

```bash
docker compose -f docker-compose.headless-runtime.yml up -d --build
```

首次会拉 node 基础镜像并 apt 装三个小包，之后重建只是复制几 MB 的 bundle。

4. 验证：

```bash
curl http://127.0.0.1:8881/health
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" http://127.0.0.1:8881/status
```

数据库和 cursor 会在 `/data`（compose named volume `headless_data`）首次启动时自动创建，无需手动建库。
若要从桌面端迁移已有数据，先停服，把 `todo_task.db` 与 `todo_task.db.sync-cursor.json`
放进 volume，再启动；注意 cursor 必须与该 DB 配套。

## 日常操作

```bash
# 查看日志
docker compose -f docker-compose.headless-runtime.yml logs -f headless

# 重启（不重建）
docker compose -f docker-compose.headless-runtime.yml restart headless

# 停止（保留数据 volume）
docker compose -f docker-compose.headless-runtime.yml down
```

## 升级

升级在本机完成，而不是服务器：

1. 本地拉取/更新源码并 `node tools/headless-server/package-runtime.mjs` 重新打包；
2. 把新的 `headless-runtime-bundle.tar.gz` 传到服务器并解压覆盖（保留 `headless.env`）；
3. `docker compose -f docker-compose.headless-runtime.yml up -d --build`。

数据库 volume 不受升级影响。

## 注意

- 容器内监听 `0.0.0.0:8881`，但 compose 只映射到宿主机 `127.0.0.1:8881`，外部机器默认访问不到。
  远程访问请在前面放 TLS 反向代理，不要把 8881 直接暴露公网。
- 服务器必须设置正确时区（compose 默认 `TZ=Asia/Shanghai`，可用环境变量覆盖），
  否则 Today 会按 UTC 计算。
- 若日志出现 `no transform has been configured`，说明本机打包时没跑 `headless:build` 的 typia 两步构建，
  重新打包即可；不要在服务器上改用旧的 esbuild-only 构建。
