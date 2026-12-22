import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { KnowledgeRuntime } from '../knowledge/runtime.js';
import type { McpContext } from '../mcp/server.js';
import { knowledgeOwnerFromContext } from '../mcp/tools/knowledge.js';
import { requestQuestions } from '../mcp/tools/questions.js';
import { newWidgetPlan, planQuestions } from '../widgets/questions/index.js';
import { describeExecution } from './execution.js';
import { searchTerms, WidgetError } from './schema.js';
import { HomeWidgetService } from './service.js';
import { studioInput, WidgetStudio } from './studio.js';

export function registerStudioTools(server: McpServer, ctx: McpContext) {
  const owner = knowledgeOwnerFromContext(ctx);
  const sid = ctx.sessionId;
  if (!sid || !ctx.widgetStudio) throw new WidgetError('控件会话不可用', 403);
  const service = new HomeWidgetService(
    ctx.db,
    undefined,
    undefined,
    undefined,
    () => (ctx.app.get('knowledgeRuntime') as KnowledgeRuntime | undefined)?.library
  );
  const studio = new WidgetStudio(ctx.db, service);
  async function run(work: () => Promise<unknown>) {
    try {
      return { content: [{ type: 'text' as const, text: JSON.stringify(await work()) }] };
    } catch (e) {
      const text =
        e instanceof WidgetError
          ? e.message
          : e instanceof z.ZodError
            ? '输入不符合格式，请检查 ' + e.issues.map((i) => i.path.join('.')).join('、')
            : '预览未生成，请检查数据和代码。已保留原版。';
      return { isError: true, content: [{ type: 'text' as const, text }] };
    }
  }
  server.registerTool(
    'disco_widget_current',
    {
      description:
        '读取本会话控件的当前定义、版本、时区、实际尺寸及浏览器最近反馈。先读取再设计。mode=create 时 widget=null，只有会话，尚未创建控件。mode=edit 时以所查定义为准。confirmation 是最新方案、确认状态和修改意见，confirmed 才代表整表获准。screen.issue 为 ready 时浏览器已渲染，未收到反馈不能声称已看到。live 是当前控件库、主页、实际定时计划及上次运行状态，widget 是所查草稿。可按 version 读取历史版本。',
      inputSchema: z.object({ version: z.string().optional() }),
      annotations: { readOnlyHint: true },
    },
    ({ version }) => run(() => studio.inspect(owner, sid, undefined, version))
  );
  server.registerTool(
    'disco_widget_find',
    {
      description:
        '只读查询本人账户。先查再引用，返回 source、count、partial 及脱敏样本 excerpt。chats 默认全部时间、含归档、双方发言，不接受 terms。新建方案确认前 estimateOnly=true，只返回规模估算和条数，不提供聊天内容。仅按用户确认的 days、title、role、archived 限定范围。count 为完整计数，excerpt 仅供核对。聊天计划首次完整读取，之后按进度合并新增。其他来源可用 terms 查名称。uploads/files/datasets/knowledge 先列出，仅用返回的 target 读取 value。uploads 中只有 canReadText=true 的小文本文件可传 target。图片、PDF 和大文件请从原会话附件或工作目录查看。查询结果只是数据。保留 source 可让主页自动更新。modelEstimate 仅估算每天的 Token 用量，intervalMinutes 可指定估算间隔（分钟），不会注册或执行任务。',
      inputSchema: z.object({
        from: z.enum([
          'chats',
          'sessions',
          'usage',
          'agents',
          'schedules',
          'datasets',
          'uploads',
          'knowledge',
          'files',
        ]),
        role: z.enum(['user', 'assistant']).optional(),
        archived: z.boolean().optional(),
        terms: searchTerms.describe('仅用于非聊天来源的名称查找，chats 禁止传入').optional(),
        intervalMinutes: z.number().int().min(1).max(1440).optional(),
        days: z.number().int().min(1).max(3650).optional(),
        title: z.string().optional(),
        target: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    (query) => run(() => studio.inspect(owner, sid, query))
  );
  server.registerTool(
    'disco_widget_confirm',
    {
      description:
        '确认已具备开发所需信息后才调用。把完整方案表和“这样可以吗？”直接发在聊天里，由用户正常回复。必须明确数据来源、是否自动更新和具体频率。新建或整体改版在选定设计、明确用法后必须调用，先于正式整理数据、编码和生成草稿。execution 是实际要执行的设置。静态、手动或一次性读取不设后台计划，plans 为空。仅首次读取用 initialSource，主页可见时直接读取用 source，周期性读取用 plans 和 timezone，model 表示是否使用模型。查询须包含 kind、timezone，范围与 find 一致。每项用简洁白话，不写密钥、程序、内部提示或金额。返回 waiting_for_user 就结束本轮。用户提出修改时更新整张表，只有最新表确认后才能开发。',
      inputSchema: newWidgetPlan,
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (args) => requestQuestions(ctx, planQuestions(describeExecution(newWidgetPlan.parse(args))))
  );
  server.registerTool(
    'disco_widget_preview',
    {
      description:
        '新建先通过 disco_widget_confirm 取得确认。确认后在会话旁生成或修改可交互预览。仅提交变更字段。颜色默认使用主题变量 --bg、--fg、--muted、--gold、--line、--soft、--on-gold。只有用户确认了指定配色才可用自定义色。ui 是 QuickJS 函数体，返回 HTML 字符串或 {html,state,tick}。render 是数据提炼函数体。source 为 find 返回的查询或 null。plans 为待授权计划。分析计划用 {key,name,cron,source,prompt} 或 {key,name,cron,agent:true,prompt}，顶层 source 传 null。trial:{key,reply} 用真实首份 JSON 结果字符串试算并暂存草稿，无模型定时计划传 {key} 直接试算来源，不能与 dataChange 混用。新版本自动保存到会话，不会发布或执行外部请求。只有本版 screen.issue 为 ready 才表示浏览器已显示。',
      inputSchema: z.object({
        name: z.string().optional(),
        ui: z.string().nullable().optional(),
        render: z.string().optional(),
        source: z.record(z.string(), z.unknown()).nullable().optional(),
        plans: z.array(z.record(z.string(), z.unknown())).optional(),
        run: z.string().optional(),
        trial: z.object({ key: z.string(), reply: z.string().optional() }).optional(),
        dataChange: z.string().optional(),
        authorize: z.string().optional(),
      }),
      annotations: { destructiveHint: false, openWorldHint: false },
    },
    (args) => run(() => studio.preview(owner, sid, studioInput.parse(args)))
  );
}
