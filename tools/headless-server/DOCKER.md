# Headless Server Docker 部署

这套 Docker 配置专门给 headless server 使用，不影响仓库现有的 web、E2E 或 SuperSync server compose 文件。

涉及文件：

```text
Dockerfile.headless
docker-compose.headless.yml
tools/headless-server/headless.env.example
```

## 1. 准备环境变量

在仓库根目录：

```bash
cp tools/headless-server/headless.env.example headless.env
chmod 600 headless.env
```

编辑 `headless.env`，至少确认：

```text
SP_HEADLESS_TOKEN=强随机 token
SP_SUPERSYNC_ACCESS_TOKEN=你的 SuperSync access token
SP_SUPERSYNC_ENCRYPTION_KEY=你的 SuperSync E2EE 密码
```

如果使用自托管 SuperSync，取消注释并填写：

```text
SP_SUPERSYNC_BASE_URL=https://sync.example.com
```

不要填写 `SP_SUPERSYNC_CLIENT_ID`，除非你在恢复一个已知的 headless 实例身份。

## 2. 启动

```bash
docker compose -f docker-compose.headless.yml up -d --build
```

查看日志：

```bash
docker compose -f docker-compose.headless.yml logs -f headless
```

查看状态：

```bash
docker compose -f docker-compose.headless.yml ps
```

## 3. 验证

健康检查：

```bash
curl http://127.0.0.1:8881/health
```

服务状态：

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  http://127.0.0.1:8881/status
```

Inbox 查询：

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  http://127.0.0.1:8881/inbox/tasks
```

`$SP_HEADLESS_TOKEN` 要从 `headless.env` 中读取，确认你本机 shell 里也有同值，或者直接把值贴到命令里。

## 4. 为什么容器内监听 0.0.0.0

compose 里设置：

```yaml
SP_HEADLESS_HOST: 0.0.0.0
```

这是因为容器端口映射必须经过容器网络。如果容器内只监听 `127.0.0.1`，宿主机映射过来的请求进不到服务。

但宿主机端口映射写成：

```yaml
ports:
  - '127.0.0.1:8881:8881'
```

所以外部机器默认访问不到，只有本机可以。若要远程访问，请在前面加 TLS 反向代理，不要把 `8881` 直接暴露到公网。

## 5. 数据位置

容器内数据目录：

```text
/data
```

包含：

```text
/data/todo_task.db
/data/todo_task.db-wal
/data/todo_task.db-shm
/data/todo_task.db.sync-cursor.json
```

这些数据存放在 compose 的 named volume：

```text
headless_data
```

数据库和 cursor 不需要手动创建，服务启动时会自动创建。

## 6. 备份

先停服：

```bash
docker compose -f docker-compose.headless.yml stop headless
```

导出数据目录：

```bash
docker compose -f docker-compose.headless.yml cp headless:/data ./headless-data-backup
```

打包：

```bash
tar -czf headless-data-backup.tgz headless-data-backup
```

恢复时先停服，把备份内容恢复回 volume，再启动：

```bash
docker compose -f docker-compose.headless.yml start headless
```

不要把不同实例的 DB 和 cursor 混用。

## 7. 升级

```bash
docker compose -f docker-compose.headless.yml down
git pull
docker compose -f docker-compose.headless.yml up -d --build
```

然后重新执行健康检查与 `/status` 验证。

提示：Dockerfile 里已经包含 typia 两步构建，不要改成单纯 esbuild，否则真实 SuperSync 返回加密 full-state op 时会报 `no transform has been configured`。

## 8. 常用命令

```bash
# 重建并启动
docker compose -f docker-compose.headless.yml up -d --build

# 停止但不删除 volume
docker compose -f docker-compose.headless.yml down

# 查看日志
docker compose -f docker-compose.headless.yml logs -f headless

# 进入容器
docker compose -f docker-compose.headless.yml exec headless sh

# 重启
docker compose -f docker-compose.headless.yml restart headless
```

## 9. 1 核 1G 服务器建议

- 保持单个 headless 容器。
- 查询端缓存 30–60 秒，不要高频轮询。
- 系统开启 512MB–1GB swap。
- 反向代理超时至少 60 秒。
- 首次接 SuperSync 时避免一次性同步超大历史账号。
