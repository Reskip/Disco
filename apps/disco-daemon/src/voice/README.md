# 语音档案后端接线

浏览器入口为 `/voice`，登录后的 API 为 `/voice/api`。本模块将该 API 代理到 NAS worker 的 `/v1`，不在 Disco 磁盘保存音频。

运行环境必须同时配置以下变量（凭据保存在源代码目录之外）：

- `DISCO_VOICE_WORKER_URL`：例如 `http://192.168.5.200:1985`。HTTP 只接受私有或回环 IP；不允许路径、查询串或 URL 内嵌凭据。
- `DISCO_VOICE_WORKER_TOKEN`：至少 32 个字符的服务端 Bearer secret。
- `DISCO_VOICE_OWNER_TENANT_ID`：有权使用这套档案的租户 ID。
- `DISCO_VOICE_ALLOWED_USER_IDS`：该租户下允许访问此档案的用户 ID 列表，逗号分隔。必须显式填写，不支持通配符。

任一变量缺失或无效时，该功能关闭。配置仅在 daemon 启动时读取。前端不能传入 NAS 地址或选择 owner；管理员身份也不绕过允许名单检查。其他用户的 status 只返回尚未配置，所有资源请求在访问 NAS 之前拒绝。浏览器 JWT、账号有效性、租户写入门禁均保留，执行器会话 token 无权访问该 API。

接口与共享类型见 `packages/core/src/types/voice.ts`。检索使用 `date_from`、`date_to`、`camera_id`、`person`、`q`、`has_text`、`offset`、`limit`。日期采用 YYYY-MM-DD，按 worker 配置的时区解释；结束日期包含当天。普通查询每页最多 100 条，导出最多 10000 条，默认导出 1000 条。音频支持单个 HTTP Range；数据流直接经过 Disco 传给浏览器。网络重定向拒绝，客户端取消时中止上游请求。

暂停/恢复请求必须带唯一 `commandId`；`acknowledged` 由 worker 返回，Disco 不把发出请求当作采集已停止。文本和说话人修订必须带 `expectedVersion`，过期版本返回 409。

本地人物登记使用 `GET/POST /speakers`，样本引用已有录音的 `recordingId/startSeconds/endSeconds`，每段 5–30 秒、每次最多 5 段，并明确确认只有该人物讲话。姓名、登记样本引用和声纹模板保存 NAS；浏览器不获得 embedding、模型路径或服务凭据。删除为 `DELETE /speakers/:id?expectedVersion=N`，仅删除该修订的声纹；逐句人工修正优先于自动匹配。声纹模型缺失时诚实返回 unavailable。

每日谈话总结使用 `GET/POST /summaries/:date?camera_id=...`，日期为上海自然日。GET 只读；POST 排队生成或返回未改变输入的现有结果。两台摄像头昨日合并摘要在上海时间次日 00:10 自动收尾，standalone daemon 启动后补查今日和昨日；今日谈话每十五分钟检查新转写并自动更新时间线，无变化不调用模型；单摄像头摘要可按需生成。NAS 保存原句来源、原句版本、输入指纹、队列租约和总结文档；每个要点必须引用可回听的真实来源 ID。未转写的录音只计入覆盖提示，不进入模型。文字或人物修正后旧总结显示 stale，重新生成保留新版本。读取既存摘要也校验来源的日期、摄像头范围、唯一 ID 和原快照指纹，损坏时明确失败。并发请求通过 NAS CAS 合并；断电后最长等待十分钟租约再接管。相同日期、输入指纹最多自动尝试三次，失败退避三十分钟；按小批次持续处理，不限制每日总字节、总句数或累计批次数。连续三次无进展停止，本轮停止后等待新的转写输入再自动继续，原文不受影响。时间线按引用的原句实际起止时间排序，时间由后端计算，不接受模型自行编写的时间。

总结沿用知识库配置的 Codex 纯文本桥接授权与同一模型。将 `scripts/voice-summarize.py`、`scripts/voice_bridge_network.py` 部署在现有 `knowledge-summarize.py` 同目录；这份专用脚本在独立进程里复用完整 SSE 校验、截止时间、分批缓存及认证，使用家庭谈话专用 prompt 和严格来源解析，不创建聊天或开放工具权限，不修改原知识库脚本。摘要模型配置/脚本缺失时显示 disabled。每次模型请求保持小批量，全天来源完整处理。提示词结合卧室、客厅的来源标签、时间和已知人物，合并重复谈话并保留各自独有的信息；设备所在房间不作为说话人位置的证据。运行中的摘要只发转写文本与来源标签，不发送原始音频或声纹向量。

摘要写入的响应丢失时，仅在回读版本恰为预期版本加一、且完整文档内容一致时确认成功，不重发 PUT。最终检查新转写暂时失败时，仍保存已生成的摘要并标为 stale；随后验证输入未变化即可确认 ready，无需再次调用模型。

录音列表为同一段连续会话生成实际存在的房间入口。进入后只加载该房间的录音和原话；列表不提供人物标注按钮，逐句标记仍在对话详情内。

当前使用 NAS SQLite 作为检索、任务、人物和总结的权威来源。尚未实现 PostgreSQL 投影索引、用户自行绑定设备或由普通用户修改共享名单。由部署配置明确列出的同租户账号可共享此档案。NAS 离线时返回明确错误，不伪装成功。说话人编号本身不能证明跨文件身份；人物匹配不判断声音来自现场还是外放。

验证命令：

```powershell
pnpm --filter @disco/daemon exec vitest run src/voice/routes.test.ts
pnpm --filter @disco/daemon typecheck
pnpm check:multitenancy-boundaries
```

主题智能检索使用 `POST /topic-search` 的 `{query}`，由已登录的同一允许账号调用纯文本 Codex 规划最多八个检索词，再对 NAS 中已有转写做只读跨日检索并生成带回听来源的回答。同一账号同时仅一项检索；候选和文字上下文有技术边界，未全覆盖时返回 `coverage.truncated`，绝不伪造日期、原句或声称检索了被截断的档案。
