# Headless Server 部署文档

本文档面向已经完成功能验证、准备把 headless server 作为常驻服务运行的场景。

Headless server 是一个纯 Node 进程，负责：

- 从 SQLite op-log 恢复 Super Productivity 的 NgRx 状态；
- 通过 HTTP 查询任务；
- 向固定 Inbox 添加任务；
- 通过 SuperSync 与其他设备同步 op-log。

它不依赖 Electron 主进程，也不需要浏览器渲染进程。

---

## 1. 运行环境

### 必需

- Node.js 22（`node:sqlite` 依赖该版本能力）
- npm
- 仓库依赖已安装：

```bash
npm ci
```

`npm ci` 的 `prepare` 阶段会执行 `ts-patch install`，这是 typia 编译转换所必需的。

### 不需要

- Electron
- 图形界面
- 浏览器
- 独立安装的 `better-sqlite3`

---

## 2. 构建

```bash
npm run headless:build
```

构建分两步：

1. 使用打了 typia patch 的 `tsc` 编译 TypeScript，生成到：

```text
tools/headless-server/.headless-tsc/
```

2. 使用 esbuild 打包成：

```text
tools/headless-server/.headless-server.cjs
```

**不要跳过第一步。** 如果只用 esbuild 编译源文件，真实 SuperSync 返回加密 full-state op 时会报：

```text
Error on typia.createValidate(): no transform has been configured
```

原因是 typia validator 没有被内联。

---

## 3. 启动

### 开发/前台启动

```bash
npm run headless:start
```

该命令会先执行 `headless:build`，再启动服务。

### 生产常驻启动

建议构建和启动分开：

```bash
npm run headless:build
node --no-warnings tools/headless-server/.headless-server.cjs
```

这样服务进程不需要每次重启都重新编译。

默认监听：

```text
127.0.0.1:8881
```

默认数据库：

```text
<工作目录>/todo_task.db
```

数据库文件不需要手动创建，headless server 会自动创建目录、数据库和表结构。

---

## 4. 环境变量

### Headless 服务自身

| 变量                  | 默认值               | 说明                             |
| --------------------- | -------------------- | -------------------------------- |
| `SP_HEADLESS_DB_PATH` | `<cwd>/todo_task.db` | SQLite 数据库路径                |
| `SP_HEADLESS_HOST`    | `127.0.0.1`          | 监听地址，生产建议保持 localhost |
| `SP_HEADLESS_PORT`    | `8881`               | 监听端口                         |
| `SP_HEADLESS_TOKEN`   | 首次生成并持久化     | REST API Bearer token            |

### SuperSync

| 变量                                 | 默认值                      | 说明                                 |
| ------------------------------------ | --------------------------- | ------------------------------------ |
| `SP_SUPERSYNC_ACCESS_TOKEN`          | 空                          | 设置后启用 SuperSync                 |
| `SP_SUPERSYNC_BASE_URL`              | 官方服务                    | 自托管时填写服务 origin，不带 `/api` |
| `SP_SUPERSYNC_ENCRYPTION_KEY`        | 空                          | SuperSync E2EE 密码                  |
| `SP_SUPERSYNC_IS_ENCRYPTION_ENABLED` | 是否有 key                  | 一般不用显式设置                     |
| `SP_SUPERSYNC_REFRESH_TOKEN`         | 空                          | 可选                                 |
| `SP_SUPERSYNC_EXPIRES_AT`            | 空                          | 可选，Unix ms                        |
| `SP_SUPERSYNC_CLIENT_ID`             | 自动生成并持久化            | 一般不要设置                         |
| `SP_SUPERSYNC_CURSOR_FILE`           | `<dbPath>.sync-cursor.json` | 同步游标文件                         |
| `SP_SUPERSYNC_APP_VERSION`           | 空                          | 可选，附加到 SuperSync 请求          |

### 推荐的最小生产配置

```bash
export SP_HEADLESS_DB_PATH='/var/lib/sp-headless/todo_task.db'
export SP_HEADLESS_TOKEN='替换为强随机 token'
export SP_SUPERSYNC_ACCESS_TOKEN='SuperSync access token'
export SP_SUPERSYNC_ENCRYPTION_KEY='SuperSync E2EE password'
```

自托管 SuperSync 再加：

```bash
export SP_SUPERSYNC_BASE_URL='https://sync.example.com'
```

### 不要设置

不要给 headless 设置：

```bash
SP_SUPERSYNC_CLIENT_ID
```

除非你明确要恢复某个既有 headless 实例身份。也不要复用桌面端/网页端的 client id，否则 SuperSync 下载时会用 `excludeClient` 过滤掉其他端的 op，导致 headless 看不到其他端修改。

---

## 5. 凭据安全

- 不要把 token、E2EE password 写入聊天、工单、仓库或日志文件。
- 生产环境建议把环境变量放到受保护的 env 文件，例如：

```bash
sudo touch /etc/sp-headless.env
sudo chmod 600 /etc/sp-headless.env
```

示例内容：

```text
SP_HEADLESS_DB_PATH=/var/lib/sp-headless/todo_task.db
SP_HEADLESS_TOKEN=...
SP_SUPERSYNC_ACCESS_TOKEN=...
SP_SUPERSYNC_ENCRYPTION_KEY=...
```

- `SP_SUPERSYNC_ENCRYPTION_KEY` 是客户端里设置的 SuperSync E2EE 密码本身，不是 base64 key，也不是导出文件。
- 如果密码错误，pull 时会解密失败；headless 不会降级成明文。
- 持久化到 SQLite `meta` 的只有 token 字段（`accessToken` / `refreshToken` /
  `expiresAt`）。`baseUrl`、E2EE 密码和加密开关每次都从环境变量读取，因此
  轮换 key 或 URL 立即生效，密码也不会进入 DB 备份。环境变量 token 变化时
  视为显式轮换，覆盖持久化的刷新 token。

---

## 6. API 使用

除 `/health` 外，所有接口都需要：

```text
Authorization: Bearer <SP_HEADLESS_TOKEN>
```

### 接口总览

| 方法       | 路径                        | 说明                                                                                                                        |
| ---------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `GET`      | `/health`                   | 健康检查，无需鉴权                                                                                                          |
| `GET`      | `/status`                   | 运行状态、hydration 信息、client id、SuperSync 开关                                                                         |
| `GET`      | `/tasks`                    | 任务列表；读取前 pull；支持 `query`、`projectId`、`tagId`、`includeDone`、`source=active\|archived\|all`、`offset`、`limit` |
| `GET`      | `/planner/tasks`            | Planner 中有日期的任务，按日期从早到晚；读取前 pull；支持 `limit`、`offset`、`fromDate`、`toDate`、`includeDone`、`query`   |
| `GET`      | `/inbox/tasks`              | Inbox 中未完成的任务；读取前 pull；支持 `query`、`includeDone`、`offset`、`limit`                                           |
| `GET`      | `/tasks/:id`                | 单个任务；本地视角，不 pull                                                                                                 |
| `GET`      | `/task-control/current`     | 当前任务或 `null`；本地视角                                                                                                 |
| `POST`     | `/tasks`                    | 创建任务；写 op → upload → pull；`201`                                                                                      |
| `POST`     | `/inbox/tasks`              | 创建 Inbox 任务；忽略 body 中的 `projectId`/`tagIds`；`201`                                                                 |
| `PATCH`    | `/tasks/:id`                | 更新任务；写 op → upload → pull；`200`                                                                                      |
| 其他写操作 | `/tasks*`、`/task-control*` | `501 NOT_IMPLEMENTED`                                                                                                       |
| 其他路径   | —                           | `404 NOT_FOUND`                                                                                                             |

### 响应与错误码

成功响应为 `{"ok":true,"data":...}`，列表和写接口还会带顶层 `sync` 对象；
失败响应为 `{"ok":false,"error":{"code":"...","message":"..."}}`。
列表接口另带 `pagination`：`{"offset":0,"limit":null,"total":12,"returned":12,"hasMore":false}`。
`offset` 从 0 开始，`limit` 必须为正整数；分页在过滤和排序之后执行。

| 状态码 | code                                                              | 场景                            |
| ------ | ----------------------------------------------------------------- | ------------------------------- |
| `200`  | —                                                                 | 查询或更新成功                  |
| `201`  | —                                                                 | 创建成功                        |
| `400`  | `INVALID_URL`、`INVALID_JSON`、`INVALID_BODY`、`VALIDATION_ERROR` | 请求格式或字段错误              |
| `401`  | `UNAUTHORIZED`                                                    | 缺少或错误的 Bearer token       |
| `404`  | `NOT_FOUND`、`TASK_NOT_FOUND`                                     | 路由或任务 id 不存在            |
| `413`  | `PAYLOAD_TOO_LARGE`                                               | JSON body 超过 1 MB             |
| `429`  | `TOO_MANY_REQUESTS`                                               | 并发请求超过 50                 |
| `500`  | `INTERNAL_ERROR`                                                  | 服务端未预期错误                |
| `501`  | `NOT_IMPLEMENTED`                                                 | 写操作尚未实现                  |
| `504`  | `REQUEST_TIMEOUT`                                                 | 请求或 SuperSync 调用超过 15 秒 |

SuperSync pull 失败时列表接口仍返回本地数据（HTTP 200），通过
`sync.ok: false` 和 `sync.error` 告知失败。

启动时若旧快照的 `schemaVersion` 低于当前版本，headless 会复用项目的
1→2→3→4 迁移链在内存中升级快照，并迁移旧 op 后再重放；不会要求删库或重新同步。
迁移结果不会写回 `state_cache`，所以每次启动都会重新迁移，但原始数据库保持不变。
若快照版本高于当前 headless 支持版本，启动仍会失败，需先升级 headless。
日期查询参数必须是真实日历日期（`2026-02-30`、`2026-13-40` 返回 `400`）；
`source`、`limit`、`offset` 等非法参数也返回 `400`，不会被误报成同步失败 `502`。

### 健康检查

```bash
curl http://127.0.0.1:8881/health
```

### 服务状态

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  http://127.0.0.1:8881/status
```

关注：

```json
{
  "superSyncEnabled": true
}
```

### 查询 Inbox 任务

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/inbox/tasks"
```

包含已完成任务：

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/inbox/tasks?includeDone=1"
```

### 添加 Inbox 任务

```bash
curl -X POST http://127.0.0.1:8881/inbox/tasks \
  -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Follow up with Alice","timeEstimate":15}'
```

Inbox 是固定 project：

```text
INBOX_PROJECT
```

`POST /inbox/tasks` 会忽略请求体中的 `projectId` 和 `tagIds`，任务始终写入 Inbox 且没有 tag。

### 查询 Planner 任务

Planner 中的任务是有规划日期的任务：`dueWithTime` 优先，按逻辑日归到某一天；
没有精确时间时才使用 `dueDay`。这与生产 Today selector 一致。结果按日期从早到晚
返回，因此过去日期排在今天之前。

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/planner/tasks?limit=20"

# 今天及之前
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/planner/tasks?toDate=$(date +%F)&limit=20"
```

支持 `limit`（正整数）、`fromDate` / `toDate`（`YYYY-MM-DD`，含当天）、
`includeDone`（默认 `false`）和 `query`（标题子串）。无日期的任务和归档项目
中的任务不会返回；Planner UI 里的日历事件、deadline 标记和重复任务投影不是
真实任务，也不会返回。参数非法返回 `400 VALIDATION_ERROR`。

### 查询 Today

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/tasks?tagId=TODAY"
```

Today 是虚拟标签，成员关系来自 `dueDay` / `dueWithTime`，不是 `tagIds` 里的 `TODAY`。

### 按 project 查询任务

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/tasks?projectId=PJ_OF_CHOICE&includeDone=0"
```

`/tasks` 支持的过滤参数：`query`（标题不区分大小写子串）、`projectId`（精确 id）、
`tagId`（精确 tag id，或虚拟标签 `TODAY`）、`includeDone`（`1`/`true` 包含已完成任务，
默认不包含）、`source=active|archived|all`（默认 `active`）。
`/inbox/tasks` 只支持 `query` 和 `includeDone`，且固定限定 `INBOX_PROJECT`。

### 查询单个任务 / 当前任务

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/tasks/TASK_ID"
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  "http://127.0.0.1:8881/task-control/current"
```

任务不存在时返回 `404 TASK_NOT_FOUND`。这两个接口是本地视角，不触发 SuperSync pull；
`currentTaskId` 在 hydration 后通常为空，属于生产 reducer 的既有语义。

### 创建普通任务

```bash
curl -X POST http://127.0.0.1:8881/tasks \
  -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"Write release notes","projectId":"PJ_OF_CHOICE","tagIds":[],"dueDay":"2026-12-09"}'
```

`title` 必填；`projectId` 可省略（省略时使用本地第一个未归档 project，若无则回退到
`INBOX_PROJECT`）；`tagIds`、`timeEstimate`、`priority`、`isDone`、`dueDay`、
`dueWithTime` 可选。`tagIds` 中的 id 必须已存在，`TODAY` 是虚拟标签不能赋值。

### 更新任务

```bash
curl -X PATCH http://127.0.0.1:8881/tasks/TASK_ID \
  -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"changes":{"title":"Write release notes v2","isDone":true}}'
```

支持的字段：`title`、`isDone`、`doneOn`、`dueDay`、`dueWithTime`、`timeEstimate`、
`priority`、`tagIds`、`projectId`、`remindAt`、`deadlineDay`、`deadlineWithTime`、
`notes`。`parentId` / `subTaskIds` 被拒绝，避免孤儿任务和循环引用。

`dueDay` / `dueWithTime`、`deadlineDay` / `deadlineWithTime` 互斥：设置其中一个具体值会自动清空
当前任务上已有的另一个字段；同一请求同时传两个具体值返回 `400`。这些日期字段以及
`doneOn`、`remindAt` 传 `null` 表示清空，清空会被持久化到 SQLite 并同步到其他端。

---

## 7. SuperSync 同步行为

### 查询前 pull

以下接口会先 pull SuperSync，再读取 selectors 返回任务：

```text
GET /tasks
GET /planner/tasks
GET /inbox/tasks
```

如果 pull 失败，请求仍返回本地已有任务，HTTP 状态为 `200`，并带：

```json
{ "sync": { "ok": false, "error": "..." } }
```

这是离线优先策略：同步失败不会隐藏 SQLite 中已有的数据。

### 写入后 upload + pull

以下接口会先写本地 SQLite op-log，然后 upload pending ops，再 pull：

```text
POST /inbox/tasks
POST /tasks
PATCH /tasks/:id
```

写响应中带 `sync` 对象：

```json
{
  "ok": true,
  "data": { "...": "..." },
  "sync": {
    "enabled": true,
    "ok": true,
    "uploadedOps": 1,
    "downloadedOps": 0,
    "appliedOps": 0
  }
}
```

如果 SuperSync 不可用：

- 本地 op 已经持久化；
- HTTP 状态仍是 `201` / `200`；
- `sync.ok` 为 `false`；
- 尚未确认的 pending op 会在后续写请求时重试上传；
- 服务端明确拒绝的 op 会标记为 `rejectedAt`，不再无限重试。
- 单个请求有 15 秒超时。超时会真正取消请求：同一个 `AbortSignal` 同时中止
  SuperSync 的下载/上传与重试等待，服务端等同步调用退出后才释放全局写锁；
  排队中的写请求和 SQLite 落盘前都会检查取消状态，因此 `504` 之后不会再有
  "迟到" 的任务创建。但如果超时恰好发生在 SQLite 提交之后，写入仍可能已经
  成功；`504` 不是幂等保证，重试写请求前应先查询任务列表。

### Cursor 与 client id

- cursor 文件记录已经处理到的 `lastServerSeq`，写入时先 fsync 再原子改名；
- `hasMorePiggyback` 为真时 cursor 只推进到实际收到的最大 seq，而不是 `latestSeq`；
- client id 是 headless 作为独立设备的身份，必须至少 5 字符且符合 SuperSync 格式；
- 凭据只持久化 token 字段：provider 刷新 token 后重启不会回退到旧 token；修改环境变量中的 token 视为显式轮换；E2EE 密码与 base URL 只读环境变量；旧版本写入 `meta` 的 `config` / `encryptKey` / `baseUrl` 记录会在启动时被改成 token-only 结构；
- 远端 op 先以 `pending` 落盘，再按 reducer → archive 副作用 → `applied` 的顺序提交；普通 reducer 失败只把真正失败的 op 标为 `failed`，同批次成功的 op 会先补做 archive 副作用再标 `applied`，full-state 失败才回滚整批；archive 失败保留 `archive_pending`，下次 pull 只重试该步骤；收到 `ARCHIVE_COMPRESS` / `ARCHIVE_FLUSH_YOUNG_TO_OLD` 时会在服务日志中告警；
- 这些文件/DB 应一起备份；不要删除 DB 却保留 cursor，这会让 headless 误以为旧 op 已处理，可能导致 sequence gap 或数据缺失；
- 收到加密 op 但未配置 `SP_SUPERSYNC_ENCRYPTION_KEY` 时会拒绝应用，避免把密文写进任务；
- hydration 重放与在线 pull 共用 bulk-replay 失败收集器：重放成功的 remote op
  会把落盘状态从 `pending` / `archive_pending` 推进到 `applied`，reducer 失败的
  op 保持 `failed`，下次 pull 只重试它，而不会把加性 op 应用两次；full-state
  失败则整批保持 `failed`；
- 两处 `loadAllData`（快照、full-state 快捷路径）都套了失败收集器：快照 reducer
  抛错时启动直接失败，不会带旧/空状态启动；full-state 载荷被 reducer 拒绝时不
  会标成 `applied`，避免 op-log 与状态永久错位；bulk 中途的 full-state op reducer
  失败同样 fail closed（与 shortcut 和生产 hydrator 一致）；hydration 中 reducer
  失败的本地 op 会写入 `reducerRejectedAt` 隔离，不会被上传到 SuperSync；
- hydration 尾部会扫描全表，对快照已覆盖但仍是 `archive_pending` 的 remote 行只补
  归档副作用（reducer 效果已在快照中，不重复 replay），成功后标 `applied`；`failed`
  行不在此列——headless 也用它表示 reducer 失败，贸然只补归档会掩盖缺失的效果；
- 远端 full-state op 只有在按 seq 顺序出现在未上传本地 op **之后** 时才会被拒绝
  （会覆盖本地写入，启动直接失败）；若 full-state 在前面、本地 op 在后重放，
  本地 op 会覆盖整包结果，属于安全顺序，正常启动。危险顺序需要先同步/上传
  本地 op 再启动。

---

## 8. 备份与恢复

### 备份

建议停服后备份以下文件：

```text
todo_task.db
todo_task.db-wal
todo_task.db-shm
todo_task.db.sync-cursor.json
```

如果修改过路径，则备份实际对应的 DB、WAL、SHM 和 cursor 文件。

示例：

```bash
systemctl stop sp-headless
tar -czf sp-headless-backup.tar.gz \
  /var/lib/sp-headless/todo_task.db* \
  /var/lib/sp-headless/todo_task.db.sync-cursor.json*
systemctl start sp-headless
```

### 恢复

1. 停止 headless server。
2. 恢复 DB、WAL、SHM 和 cursor 到原路径。
3. 确认文件权限允许运行用户读写。
4. 启动服务。
5. 调用 `/status` 和 `/inbox/tasks` 验证。

不要把 A 实例的 DB 和 B 实例的 cursor 混用。

---

## 9. systemd 示例

创建 `/etc/systemd/system/sp-headless.service`：

```ini
[Unit]
Description=Super Productivity Headless Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=sp-headless
Group=sp-headless
WorkingDirectory=/opt/sp-headless
EnvironmentFile=/etc/sp-headless.env
ExecStart=/usr/bin/node --no-warnings /opt/sp-headless/tools/headless-server/.headless-server.cjs
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

启用：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sp-headless
sudo journalctl -u sp-headless -f
```

代码更新后：

```bash
cd /opt/sp-headless
git pull
npm ci
npm run headless:build
sudo systemctl restart sp-headless
```

---

## 10. Docker Compose 部署

仓库提供了两套 headless Docker 配置，按服务器配置选择：

### 10.1 小服务器（如 1C1G）— 推荐本地构建 bundle 再上传

`Dockerfile.headless` 在容器内完成 `npm ci` + patched `tsc` + `esbuild`，1C1G 机器会非常慢甚至 OOM。
更稳的做法是**在本地编译，把自包含的 bundle 打到服务器**，服务器镜像只复制文件、不编译：

本地（有完整工具链）：

```bash
npm run headless:package-runtime
# 生成 ./headless-runtime-bundle.tar.gz
```

传到服务器：

```bash
scp headless-runtime-bundle.tar.gz user@server:~/
ssh user@server
tar -xzf headless-runtime-bundle.tar.gz && cd headless-runtime
cp headless.env.example headless.env && chmod 600 headless.env
# 编辑 headless.env，填入 token 与 SuperSync 凭据
docker compose -f docker-compose.headless-runtime.yml up -d --build
```

服务器的 `--build` 只做 `COPY .headless-server.cjs` + apt 装三个小包（tzdata/ca-certificates/tini），几秒完成。
bundle 已验证可在无 `node_modules` 的目录独立启动。真实凭据、数据库、cursor、源码都不在压缩包里；
打包内容以 `tools/headless-server/package-runtime.mjs` 的白名单为准。

涉及文件：

```text
Dockerfile.headless.runtime
docker-compose.headless-runtime.yml
tools/headless-server/package-runtime.mjs
tools/headless-server/DEPLOY-RUNTIME.md   # 打进包里的服务器运行手册
```

### 10.2 资源充足的机器 — 容器内完整构建

```text
Dockerfile.headless
docker-compose.headless.yml
tools/headless-server/headless.env.example
tools/headless-server/DOCKER.md
```

快速启动：

```bash
cp tools/headless-server/headless.env.example headless.env
chmod 600 headless.env
# 编辑 headless.env，填入 token 与 SuperSync 凭据
docker compose -f docker-compose.headless.yml up -d --build
```

两种方式的容器内都监听 `0.0.0.0:8881`，宿主机只映射：

```text
127.0.0.1:8881:8881
```

数据在 named volume `headless_data` 中，路径为 `/data`。

更完整的 Docker 使用、备份、升级和排错说明见：

```text
tools/headless-server/DOCKER.md
```

---

## 11. 反向代理与网络

生产建议：

- headless 只监听 `127.0.0.1:8881`；
- 用 Nginx / Caddy / Traefik 提供 HTTPS；
- 反向代理把请求转发到 `http://127.0.0.1:8881`；
- 防火墙只暴露 443；
- 不直接把 8881 暴露到公网。

如果确实要绑定其他地址：

```bash
export SP_HEADLESS_HOST='0.0.0.0'
```

必须同时配置 TLS、防火墙和 Bearer token。

---

## 12. 故障排查

| 现象                                   | 检查方向                                                          |
| -------------------------------------- | ----------------------------------------------------------------- |
| `401 UNAUTHORIZED`                     | Bearer token 是否正确                                             |
| `sync.ok=false`                        | SuperSync token、base URL、网络、sequence gap；本地数据仍可用     |
| `no transform has been configured`     | 是否用了旧的 esbuild-only 构建；重新执行 `npm run headless:build` |
| `Failed to decrypt`                    | `SP_SUPERSYNC_ENCRYPTION_KEY` 是否和客户端一致                    |
| `superSyncEnabled: false`              | `SP_SUPERSYNC_ACCESS_TOKEN` 是否为空                              |
| 看不到其他端新增任务                   | headless 是否复用了其他端的 client id                             |
| 启动报 SQLite 权限错误                 | DB/cursor 文件属主或目录权限错误                                  |
| `schemaVersion ... newer than current` | 数据库由更高版本的 headless 写入，先升级 headless                 |
| `504 REQUEST_TIMEOUT`                  | 请求或 SuperSync 调用超过 15 秒；检查网络与 provider 响应速度     |
| 重启后 token 变了                      | `SP_HEADLESS_TOKEN` 未设置且 DB 被删除                            |

---

## 13. 当前限制

- 只有 `GET /tasks`、`GET /planner/tasks` 和 `GET /inbox/tasks` 会在读取前同步。
- `GET /tasks/:id` 和 `GET /task-control/current` 是本地视角。
- headless 不会上传 full-state op（备份恢复、repair、整包导入）；接收远端整包导入时会替换归档表。
- 远端归档 flush/compress 不会在 headless 中重放：young/old 分层可能与其它端不同，但任务本身仍在归档表中。
- `DELETE` 和 task-control 写接口仍返回 `501`。
- 并发冲突依赖 op-log / vector-clock 语义，没有 UI 冲突裁决。
- Docker/Linux 必须设置正确的 `TZ`（并在镜像中安装 `tzdata`），否则 Today 按 UTC 计算。

---

## 14. 验收清单

部署完成后建议逐项确认：

```bash
curl http://127.0.0.1:8881/health
```

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  http://127.0.0.1:8881/status
```

```bash
curl -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  http://127.0.0.1:8881/inbox/tasks
```

```bash
curl -X POST http://127.0.0.1:8881/inbox/tasks \
  -H "Authorization: Bearer $SP_HEADLESS_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"title":"deployment smoke test"}'
```

确认：

- `/status` 中 `superSyncEnabled` 为 `true`；
- 写入响应 `sync.ok` 为 `true`；
- 在其他 SuperSync 客户端能看到该任务；
- 其他客户端新增任务后，`/inbox/tasks` 能看到；
- 重启服务后 token、client id、cursor 和任务都保留；
- `GET /tasks?limit=1&offset=0` 返回的 `pagination.total` 与全量任务数一致；
- 本地开发可在改完代码后运行 `npm run test:headless`，它会同时执行 focused
  unit tests（凭据轮换、旧凭据清理、取消信号、远端 op 部分失败、hydration 状态
  推进与 full-state 顺序、archive 幂等、Today 跨天）和端到端冒烟验证。
