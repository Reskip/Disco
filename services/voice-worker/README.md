# Disco 语音档案 Worker

NAS 运行的双摄像头音频采集与档案服务，**go2rtc 和 Worker 统一为一个 Docker 容器**。Python 3.9+，常规构建使用 Python 3.11；本次 NAS 可复用已有 Python 3.9.22 镜像。核心 HTTP、SQLite、持久任务队列均使用标准库。默认摄像头为卧室和客厅，首次启动均暂停。先用 `ASR_ENABLED=false` 验证采集，再单独配置并授权云识别。

## 已实现及边界

- 从 go2rtc RTSP 取音频，FFmpeg 转为 16 kHz 单声道 PCM。WebRTC VAD(2) 只做廉价候选切片：累计 300 毫秒命中、约 0.51 秒前滚、1.02 秒尾静音，最长 120 秒。候选还须通过本地 Silero v5.0 ONNX 的连续语音判定才编码存档；单纯 WebRTC 计数不能授权保存或云提交。固定 CPU 单线程、16 kHz、512 样本窗，sherpa 管理 v5 的 64 样本上下文，每段前后 reset，绝不共享两摄像头的隐藏状态。
- Silero 默认阈值 0.75、连续触发至少 0.30 秒，最终至少一段 0.40 秒、总计至少 0.40 秒神经语音；仅在神经确认的语音区间再检查 RMS 不低于 -42 dBFS。响度只作近静音复核，不能单独作为人声证据，也不把稀疏小脉冲仅按总时长相加放行。归档 sidecar 保留模型 hash、判定参数和区间；提交 ASR 前仍须重新校验实际 FLAC 的 SHA256、解码并独立运行神经检测。旧录音无神经证据也能在本地重新核验；明确无语音标为 `not_speech`，原录音保留且不再重试上传。模型缺失、hash 不符、推理错误均拒绝保存/上传，不回退 WebRTC 放行；已提交的云任务仍查询原 ID。短促/轻声可能漏检，不能保证排除所有响动；需要家庭场景的真实正负样本验收。
- 音频、SQLite、原始云结果、修订记录均写入 NAS 挂载的运行目录，不写入源码。FLAC 及 sidecar 采用临时文件和原子重命名，重启扫描 sidecar，验证元数据及完整 SHA256 后补索引。写完 sidecar、尚未将 `.flac.partial` 转正便中断时，通过同目录硬链接排他且原子地发布最终文件，再移除临时链接，避免覆盖已出现的不同音频；该恢复中途再次中断也可继续。损坏、元数据冲突或不支持硬链接的文件保持原位，原因写入 `state/recovery-report.json` 并在 Docker 日志提示。编码失败的 PCM 保留 `spool`，需要人工恢复，尚未提供恢复按钮。
- 两路独立采集；断流结束当前 session 并重连。每段保留 session ID、首帧接收 UTC 时间与样本偏移。绝对时间是 NAS 接收时间估计，包含网络延迟，不能当摄像机硬件时钟。不会把断线缺失区间补成连续录音；完整原因在 SQLite `sessions` 表。
- 默认腾讯云 `CreateRecTask` 普通 `16k_zh` 引擎，`SourceType=1` 直传 FLAC，实际文件不超过 5,000,000 字节；无需 COS、公开 URL、回调公网入口或云 SDK。固定单声道、`ResTextFormat=3`、`SpeakerDiarization=1`，不启用额外付费的角色认证/情绪/语义分段/LLM 后处理。TC3 标准库签名、单次 POST 无隐式提交重试。异步任务 ID、provider、提交时间持久化，重启继续查原任务；腾讯任务只保存 24 小时且跨日 ID 可重复，本地 UUID/attempt 才是索引。超过 24 小时停止查询，转 `result_unknown`。提交网络错误或进程中断保守标记 `submission_unknown`；两类未知状态禁止重提，需要管理员核查云控制台。
- 上传失败和明确的云任务失败可手动重试。查询暂时失败自动重试原任务。每次提交在 SQLite 事务内登记并独占认领，保留按日期统计的已提交/实际识别时长以供诊断，不因累计时长中止提交；未实现保留期限自动删除。
- 查询、逐句文字和人物修正、FLAC Range 回放、JSONL/TXT 导出均已实现。修正需 `expectedVersion`，保存原文与审计。代理必须用当前已认证用户覆盖 `actorUserId`。Worker 的 Bearer 密钥等于受信任后端身份，不能交给浏览器。
- 本地声纹注册/比对使用单 CPU 推理线程的 WeSpeaker 中文 CNCeleb ResNet34 ONNX，经 sherpa-onnx 加载。模型文件只读且必须匹配配置的 SHA256；运行期不下载模型。人物 UUID、模板、样本引用与操作审计均在 NAS SQLite，公开接口不返回特征向量/路径。用户明确确认单人样本后登记 1–5 段 5–30 秒区间，每段至少 3 秒 VAD 净讲话；若已有转写显示多个局部发言人则拒绝。多样本取归一化均值，明显不一致或重复声纹拒绝。
- 已完成 ASR 的录音按单文件局部 speaker ID 聚合纯净、无重叠区间，至少 1.5 秒有效讲话后比较已注册模板。缺少局部 speaker ID 时各句独立处理；只在相似度至少 0.70 且优于第二候选至少 0.08 时赋予跨文件人物 UUID，其余保留未知。分数是余弦相似度，不是身份正确率。短句、噪声、多人重叠可能无法识别，尚需用户自己的摄像头/房间样本校准和真实 A/B 验收；不会凭文本推断真人身份、访客或媒体类别。
- 手动修正人物标记为 `manual`，后台比对不可覆盖。登记/删除人物会重新处理历史已转写录音；删除 CAS 检查版本，移除模板/样本引用，已有自动标签恢复未知，原录音和手动标签保留。模型改变时旧模板不会跨模型混比，需要重新登记。未配模型时诚实报告不可用。
- `paraformer` 老适配仅保留历史兼容；默认镜像不再安装 OSS SDK。腾讯任务不会触碰旧 provider 的 ID、对象清理队列或重试。已有旧云未知任务须在原 provider 人工核查。

## 配置与启动

运行数据、环境文件、凭据、构建产物均放在仓库之外。本服务只通过 Docker 管理，不安装宿主 systemd 服务或 venv。容器使用 host network、只读根文件系统与 UID 1000 / GID 10，配置目录挂载 `/config:ro`，档案目录挂载 `/data:rw`。NAS 数据目录须允许该 UID/GID 读写。Worker API 绑定 `192.168.5.200:1985`，只允许 Disco 后端访问；go2rtc RTSP 绑定 `127.0.0.1:8554`，由同容器 Worker 读取。Worker 本身提供 HTTP；跨不可信网络须在反代层使用 HTTPS。

最小外部环境文件示例（示例中不含真实凭据）：

```dotenv
VOICE_DATA_ROOT=/data
WORKER_API_TOKEN=replace-with-a-random-secret-at-least-24-characters
HTTP_HOST=192.168.5.200
HTTP_PORT=1985
FFMPEG_PATH=/usr/bin/ffmpeg
GO2RTC_BINARY=/usr/local/bin/go2rtc
GO2RTC_CONFIG=/config/go2rtc.yaml
ASR_ENABLED=false
CLOUD_UPLOAD_ENABLED=false
ASR_PROVIDER=tencent
TENCENT_ASR_REGION=ap-beijing
SPEAKER_MODEL_PATH=/models/wespeaker_zh_cnceleb_resnet34.onnx
SPEAKER_MODEL_SHA256=f86cd6c509f331f0e20b07bd48d1b2eb7de54202643401c4e84695ac861a0e5a
SPEECH_GATE_MODEL_PATH=/models/silero_vad_v5.onnx
SPEECH_GATE_MODEL_SHA256=6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396
SPEECH_GATE_THRESHOLD=0.65
SPEECH_GATE_MIN_CONTINUOUS_SECONDS=0.25
SPEECH_GATE_MIN_SEGMENT_SECONDS=0.35
SPEECH_GATE_MIN_TOTAL_SECONDS=0.35
SPEECH_GATE_MIN_RATIO=0
LOCAL_UTC_OFFSET=8
MIN_FREE_BYTES=1073741824
CAMERAS_JSON=[{"id":"bedroom","name":"卧室","rtspUrl":"rtsp://127.0.0.1:8554/bedroom"},{"id":"livingroom","name":"客厅","rtspUrl":"rtsp://127.0.0.1:8554/livingroom"}]
```

`WORKER_API_TOKEN_FILE=/config/worker-token` 可替代环境变量存放密钥。米家认证和摄像头来源写入外部 `/config/go2rtc.yaml`，不放入镜像；该文件须允许 UID 1000 / GID 10 读取。go2rtc 的 RTSP 别名应为 `bedroom` 和 `livingroom`。host network 下两者均使用回环地址，无需暴露 RTSP 给局域网。

go2rtc 配置中的监听设置示例（其余认证和 streams 使用外部已有配置）：

```yaml
api:
  listen: "127.0.0.1:1984"
rtsp:
  listen: "127.0.0.1:8554"
webrtc:
  listen: ""
log:
  level: error
```

使用 `compose.example.yaml`，在外部设置 `VOICE_ENV_FILE`、`VOICE_DATA_ROOT_HOST`、`VOICE_CONFIG_ROOT_HOST`、`VOICE_MODEL_ROOT_HOST` 和 `VOICE_BUILD_CONTEXT`。模型目录挂载 `/models:ro`。构建上下文应在仓库之外，包含本目录 Dockerfile、requirements 文件、voice_worker 目录、supervisor.py，以及经过验证的 Linux go2rtc 二进制，文件名为 `go2rtc`；不要把密钥或真实配置复制到构建上下文。

正式 Dockerfile 的 `BASE_IMAGE` 默认 `python:3.11-slim`，安装容器内 FFmpeg 与 VAD，不直接挂载 NAS 宿主 FFmpeg，以免动态库不兼容。首次构建需要访问镜像、apt 和 pip；DockerHub 无法访问时可复用已有含 FFmpeg/VAD 的依赖镜像。`INSTALL_SPEAKER=true` 安装 `requirements-speaker.txt` 的 CPU 依赖（sherpa-onnx 2.0.1、numpy 1.26.4）；模型单独挂载，不写入源码。Linux x86_64 CPython 3.9 离线 wheel 已验证官方 PyPI SHA256，部署端仍须跑实际容器测试与资源基准。

容器入口 `python /app/supervisor.py` 同时启动 go2rtc 与 Worker，并把日志送至 Docker。任一进程意外退出（包括返回 0）都会停止另一进程，容器返回非零，由 `restart: unless-stopped` 统一恢复。SIGTERM/SIGINT 会请求两个进程平稳停止，Worker 关闭采集并保存末段；默认等待 100 秒，超时杀死相关进程组并返回非零。compose 设置 120 秒停止宽限期。配置和数据库保留在挂载目录，重建容器不会重置历史。`SUPERVISOR_STOP_TIMEOUT` 可调整为 1–300 秒，Docker 停止宽限期须更长。

云识别需外部注入专用 CAM 子用户 `TENCENT_SECRET_ID`、`TENCENT_SECRET_KEY`（也支持各自 `_FILE`），仅授权 `name/asr:CreateRecTask` 与 `name/asr:DescribeTaskStatus`。`ASR_ENABLED=true` 和 `CLOUD_UPLOAD_ENABLED=true` 同时满足才可发送录音至腾讯云；单开关、无授权或 VAD 证据不足均不上传。免费额度、后付费状态需在腾讯控制台实际核验。声纹注册、特征和身份比对始终本地完成，不调用腾讯云声纹 API。

声纹自动匹配仅处理完成 ASR 且尚未做过身份匹配的录音。登记人物或补充参考音频后，新录音使用最新模板，已处理的历史录音不自动重匹配，服务重启也不会触发全量重算。人工标注始终优先；删除人物仍会清除历史中由该声纹自动赋予的身份标签。

模型来自 [sherpa-onnx 官方 release](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models)，26,534,363 字节，SHA256 如上；上游未提供 digest，本次从官方 HTTPS 下载后固定本地 hash。保留 sherpa-onnx/WeSpeaker LICENSE 及上游模型说明；[WeSpeaker 模型卡](https://huggingface.co/Wespeaker/wespeaker-cnceleb-resnet34) 标注 Apache-2.0，上游预训练文档同时说明模型受相应训练集许可约束。

神经门槛模型使用 [Silero 官方 v5.0 固定 tag](https://raw.githubusercontent.com/snakers4/silero-vad/refs/tags/v5.0/files/silero_vad.onnx)，2,313,101 字节，SHA256 如配置，许可 [MIT](https://github.com/snakers4/silero-vad/blob/v5.0/LICENSE)。[sherpa 官方文档](https://k2-fsa.github.io/sherpa/onnx/vad/silero-vad.html) 确认支持 v5；本次复用已安装的 sherpa-onnx 2.0.1/numpy，无 PyTorch、无新云 API。环境中的 `SPEECH_GATE_*` 允许显式调整门槛，须先只读比较真实样本，不能把旧 ASR 是否返回文字当成真人标注真值。

## HTTP 契约

除 `GET /health` 外都需 `Authorization: Bearer <WORKER_API_TOKEN>`。浏览器通过 Disco `/voice/api` 代理到 Worker `/v1`；Worker 不设置跨域开放。JSON 字段为 camelCase，筛选参数沿用下表。错误 JSON 为 `{ "error": "说明" }`，不返回原始异常、文件路径、RTSP URL 或签名 URL。

| 方法与路径 | 请求/返回 |
| --- | --- |
| GET `/health` | 进程存活信息，不能代表采集正常 |
| GET `/v1/status` | `capabilities, cameras, usage, queue, speakerMatchingStatus, asrStatus, vadEngine` |
| GET `/v1/recordings` | `date_from, date_to` 本地日期（均含当日），`camera_id, person, q, has_text, limit, offset`；返回 `items,total,limit,offset` |
| GET `/v1/recordings/:id` | `{recording,utterances}` |
| GET/HEAD `/v1/recordings/:id/audio` | FLAC，支持单个 bytes Range，206/416 |
| PATCH `/v1/utterances/:id` | `{expectedVersion,text?,person?,actorUserId?}`，返回修正后的句子；版本冲突 409 |
| POST `/v1/recordings/:id/retry` | 明确失败返回 `{id,state:"saved"}`；其余 409 |
| GET `/v1/export` | `format=jsonl|txt` 及相同筛选；导出最多 10000 段，仅公开字段 |
| POST `/v1/cameras/:id/control` | `{action:"pause"|"resume",commandId}`；返回 `{commandId,cameraId,desiredState,acknowledged}` |
| GET `/v1/speakers` | `{available,items:[{id,name,version,sampleCount,createdAt,updatedAt}],model:{name,ready},message}`，不返回生物特征 |
| POST `/v1/speakers` | `{name,samples:[{recordingId,startSeconds,endSeconds}],confirmedSingleSpeaker:true,actorUserId?}`；返回人物公开项 |
| DELETE `/v1/speakers/:id` | `{expectedVersion,actorUserId?}`，版本一致才删除声纹；返回 `{deleted:true,id}` |

`acknowledged` 不等于命令已入库：暂停须 FFmpeg 退出且当前片段落盘后为 true；8 秒内未完成为 false，可继续通过 status 等待。恢复最初通常为 false，首次收到音频后 actual state 为 recording。重复 `commandId` 不重新执行被后续命令覆盖的旧指令。新指令应生成新 ID。

recording 字段：`id,cameraId,cameraName,startedAt,endedAt,durationSeconds,state,taskId,error,createdAt,utteranceCount,captureSessionId,sampleOffset,sampleRate`。utterance 字段另含 `personId,identitySource,matchScore`；`personId` 为跨文件本地人物 UUID，`speakerLocalId` 仅在单个云任务内有效。句子时间相对其所属 FLAC；播放定位不应减去日期或拼接不同 session 的时长。

## 验证

```console
python -m unittest discover -s tests -v
```

测试使用合成帧、临时 SQLite、伪云服务/声纹模型和回环 HTTP，不访问真实摄像头、账号或付费 API。覆盖静音/短瞬态、VAD 证据提交门槛、腾讯 TC3 签名和直传参数、24 小时 ID 过期、提交认领并发与历史等待状态迁移、未知提交保护、完整文件恢复、修订审计、声纹注册/CAS删除/跨文件人物 UUID/歧义保留未知/手动优先，以及既有鉴权、Range、导出与 supervisor。模型自身准确率和硬件性能必须用实际 NAS 与用户样本另验，合成模型测试不能代替声纹精度验收。

上线短测应另行确认：两路 Opus 解码 → 暂停/恢复 → 有声片段保存为可播放 FLAC → 断线后新 session → 服务重启保留队列。云识别需授权后的独立小样本验收；代码测试通过不表示真实 ASR 已验收。
