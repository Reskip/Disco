# 宿主机 Codex 用量同步

此功能由本机 PostgreSQL 独立部署按需启用。宿主机的 Codex 用量累加到指定账号的首页、模型统计、用量曲线和排行中。已有任务、对话、模型偏好和自定义单价保持原样。

## 启动与账号

- `apps/disco-daemon/src/startup.ts` 在启动时检查 `DISCO_DATA_HOME/host-codex-usage.json`。缺少这个文件的部署不会启动同步。运行时配置必须位于源码目录之外。
- 配置包含 `enabled`、`tenantId`、`userId`、小写的 `ownerName` 和 `accountHash`。账号指纹使用 `host-codex-events.mjs` 的 `digest(creator_account_id, creator_user_id)`，由管理员核对宿主机身份后绑定。每次写入在事务内绑定租户并核实用户 ID 与用户名。
- 采集线程使用服务自带的 Node 24 和根目录下的 `scripts/host-codex-*.mjs`。服务启动后自动跟随，每轮完成约 5 秒后再次读取，首页已有的轮询间隔为 30 秒。移开启用文件后重启服务可以暂停采集，保留已计入的历史。
- 本机的 `DISCO_HOST_CODEX_HOME` 与 Disco 执行器的 `DISCO_CODEX_RUNTIME_HOME` 必须分开。只读打开宿主机的 `state_5.sqlite`，仅处理会话索引指定的 `sessions` 和 `archived_sessions` 下的普通文件。支持 JSONL 和 Zstandard 压缩的 JSONL。带身份的会话必须匹配账号指纹。没有身份字段的旧记录依赖宿主机目录归属和客户端来源识别。

## 计数与恢复

自动审批模型 `codex-auto-review` 不计入用量、费用、排名、模型分布或时间曲线。历史采样仍可核对。同步时只推进累计计数的基线，避免把审查用量转给后续模型。重试和重新对账也会排除这部分。直接查询原始账本时，统计口径需加上 `coalesce(lower(model), '') <> 'codex-auto-review'`。

程序读取会话头、模型与轮次标记、用量事件。只有 Codex 桌面端、官方 CLI 或编辑器来源进入统计。Disco 执行器及其他 SDK 来源被排除。采集器不存储对话正文、命令输出或附件。

按累计计数的增量入账，重置时采用可验证的当次计数。子会话继承的基数、父会话中相同的计数快照、重复事件都不再累计。缓存输入属于输入的一部分，推理输出包含在输出中。历史时间沿用源记录，旧版重新写入的事件只能按可用的时间和轮次起点定位。无已知单价的模型保留用量，不猜测费用。

本机 SQLite 检查点位于 `DISCO_DATA_HOME/host-codex-usage/`。完整行的偏移、增量和待写入标记在同一个事务提交，末尾半行留到下一轮。重启按上次进度继续。源文件重写或压缩时使用事件指纹去重。数据库写入成功后才确认本机待写入标记，重试使用相同的记录 ID 和绝对累计值。

PostgreSQL 的 `task_usage_ledger` 中，`hc:` 前缀标识宿主机记录。每条仅覆盖一个会话、轮次、模型和 UTC 小时，内部保留累计采样。查询完整小时的粗粒度曲线可直接合计，30 秒和部分时间窗按事件计算。宿主机记录不增加 Disco 的任务数、会话数或运行时长。

## 验证

单独运行 `node --test scripts/host-codex-usage.test.mjs`。后端覆盖 `src/services/leaderboard.test.ts` 和 `src/startup.test.ts`。日志中 `[host-usage]` 标记本轮读取与更新计数。对账时在绑定的租户和用户范围内比较宿主机记录的总数与各条最后一个采样的合计，再与本机 SQLite 的 `sum(input+output)` 核对。
