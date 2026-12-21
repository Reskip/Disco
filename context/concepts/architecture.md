# Disco 运行结构

独立对话属于一个账号。智能体也属于账号，同一个智能体的会话共享它的能力和记忆。两类会话都通过 Codex 执行。创建会话无需 Git 仓库。

| 入口 | 职责 |
| --- | --- |
| `apps/disco-ui/src` | 浏览器界面、消息订阅、控件编辑和设置 |
| `apps/disco-daemon/src/main.ts` | 启动服务，加载配置和认证，连接数据库，提供 UI 和实时接口 |
| `apps/disco-daemon/src/register-routes.ts` | 注册请求处理、队列、上传、任务和会话操作 |
| `apps/disco-daemon/src/register-services.ts` | 注册服务和事件 |
| `packages/core/src/db` | 持久化、租户隔离、迁移和聊天变更记录 |
| `packages/executor/src` | 调用 Codex，转发进度和结果，管理执行环境 |
| `apps/disco-daemon/src/home-widgets` | 按账号保存个人控件，校验用户确认的更新方案 |
| `apps/disco-daemon/src/knowledge` | 索引、归纳、引用和知识库检索 |

## 任务和数据边界

队列由数据库决定。补充指令交给当前任务，排队消息创建后续任务。实时发布使用经过认证的租户、账号和会话范围。详见[任务排队](task-queueing.md)和[执行状态](task-runtime-state.md)。

用户的文件、控件、历史会话、技能和用量记录属于运行数据。构建和部署只处理源码、依赖与发布资源。工作目录约定见[开发指南](../../AGENTS.md)。文件访问检查见[目录权限](daemon-filesystem-boundary.md)。
