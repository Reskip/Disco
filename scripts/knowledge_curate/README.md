# 本机知识归纳试点

这是隔离运行的阅读稿生成器。它不注册后台任务，不写入 Disco 知识库，也不接管已有 Markdown。每个用户和批次使用单独的私有工作目录，放在仓库外。

L0 的依据只保存引用。新建的 sources 目录记录条目 ID、类型、版本和长度。每次需要原文时，通过当前账号的只读知识库桥在内存中解析。归档被删除、无权读取或版本变化时，依赖该版本的处理会停止。重新选取来源并核对受影响的结论后再生成新稿。旧批次仍可读取，未自动迁移或清除。L1 和 L2 保留归纳文字，来源定位保存 UTF-16 区间和 SHA-256。阅读页的归档链接打开宿主机当前版本，不保证与引用版本相同。

## 运行次序

1. 在仓库外准备一份已获授权的来源清单。每个来源需要 code、entryId、kind、contentHash 和 charsUtf16。snapshot.mjs 只读主版本消息和已解析文档，每页携带版本号，核对类型、偏移、UTF-16 长度和 UTF-8 SHA-256。在工作目录中创建新的 sources 子目录。读取中断时没有 ready.json，后续步骤会拒绝该快照。
2. 使用 Disco 已配置的 OpenViking Python 环境运行 extract.py。沿用宿主机 Codex 订阅适配器。模型可处理已选原文，不取得本地文件访问或工具权限。按消息或段落提炼单题判断，拒绝缺失引用。长输入的相邻块有两条重叠。模型输出异常时重试，必要时二分输入。已完成来源按同一快照续跑。修改分段方案或抽取提示时换新工作目录。
3. 运行 curate.py。至少三条判断的主题进入归并候选，短摘录有相同名称、别称或页面标识时也可参与匹配。这个门槛仅供本次试读压缩目录，不能视为可信度评分。多个成员和阶段较多的材料另发起合成。其余用原观测分节。计划、摘录、模型暂缓项分开统计。冲突、合并、关系识别仍可能有误。
4. replay.py 用已选同一主题的实际消息演示逐次修订。每步只给上一版与新增原话。顺序、倒序、三次重复先按原时间和事件指纹排序去重再比较，SQLite 只用于本地重放和写入保护实验。它没有验证生产调度、实时插入旧事件或生产并发安全。表格复算器只支持已显式列出左右对齐项的五列表格。
5. methods.py 使用选中的案例提出跨题方法，再用本机 Ollama 的 qwen3-embedding:0.6b 检索相近的限制、错误与反例。复核使用另一次独立上下文，仍是相同模型。每条核心规则必须映射到至少两个案例。不同案例可能来自同一段会话，不能推断它们是独立来源。refine.py 对照纳入的观测目录查漏，organize.py 再比较几篇方法，检查新增条目是否放错了文章。两者输入不含验收题，保留未修订版供对照。
6. evaluate.py 在生成后才读取问题，检索只接收题目和范围。首条记录、原文片段和复算表格在内存中用于回答。检索报告只保留题号、范围和带引用的命中记录。不同资料范围和首条的请求不共享上下文。audit.py 最后校验预先登记的来源位置、引用闭合、输入覆盖、缓存重建和锚点缺失。引用存在不证明推理成立，按题人工评分。deliver.py 输出独立 HTML 阅读页与 Markdown，需空目录。HTML 搜索执行本地字符串匹配，没有加载语义模型。
7. 拒绝把试读目录、评估题、身份配置或中间数据提交到 Git。读者手中的副本不会同步后来的更改和删除。正式接入前仍需租户级授权、逐条复核、手改保护、删除传播、缓存失效与真实网页和 Agent 回归。

## 本机命令模板

从仓库根目录运行。自行传入新建私有目录 $work、清单 $manifest、桥配置 $hostConfig、回答测试集 $questions 和新的导出目录 $output。$runtime 为已配置的 openviking.summary 对象。$focus 是选中的来源编号数组，$events 是同一问题的实际消息定位数组。不要把密钥作为命令行参数。

~~~powershell
$cli = 'scripts/knowledge_curate'
$python = $runtime.pythonExecutable
$config = $runtime.configPath
$env:NO_PROXY = 'localhost,127.0.0.1,::1'
$env:DISCO_KNOWLEDGE_HOST_CONFIG = (Resolve-Path -LiteralPath $hostConfig).Path
if ($runtime.codexAuthFile) { $env:OPENVIKING_CODEX_BOOTSTRAP_PATH = $runtime.codexAuthFile }
if ($runtime.authStorePath) { $env:OPENVIKING_CODEX_AUTH_PATH = $runtime.authStorePath }
node "$cli/snapshot.mjs" $hostConfig $manifest (Join-Path $work sources)
& $python -B -X utf8 "$cli/extract.py" $work $config
& $python -B -X utf8 "$cli/curate.py" $work $config
& $python -B -X utf8 "$cli/replay.py" $work $config --events $events
& $python -B -X utf8 "$cli/methods.py" $work $config --focus $focus
& $python -B -X utf8 "$cli/refine.py" $work $config
& $python -B -X utf8 "$cli/organize.py" $work $config
& $python -B -X utf8 "$cli/evaluate.py" $work $config --questions $questions
& $python -B -X utf8 "$cli/audit.py" $work $config --manifest $manifest --questions $questions
& $python -B -X utf8 "$cli/deliver.py" $work $output
~~~

每一步成功后再运行下一步。评估报告由评审者根据输出撰写。为确保一致，audit.py 用清单 sets.annotated 中的来源作为方法生成范围。原文和缓存里可能含有隐私数据。试读版仅用于资料所有者本机复核。

## 不依赖线上环境的测试

~~~powershell
node --test scripts/knowledge_curate/snapshot.test.mjs
python -B -X utf8 -m unittest discover -s scripts/knowledge_curate -p 'test*.py'
~~~
