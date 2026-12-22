import type { QuestionsParams } from './widget';

export type WidgetProposal = NonNullable<QuestionsParams['widgetPlan']>;

/** The persisted assistant text and the fields used by the studio share a single source. */
export function widgetProposalText(plan: WidgetProposal) {
  const escapeCell = (value: string) =>
    value
      .replace(/\s+/gu, ' ')
      .trim()
      .replace(/[\\|`*_<>[\]~$]/gu, '\\$&');
  const rows = [
    ['样式与交互', plan.style],
    ...(plan.customPalette ? [['指定配色', plan.customPalette]] : []),
    ['数据来源', plan.source],
    ['首次加载', plan.initial],
    ['是否自动更新', plan.autoUpdate ? '是' : '否'],
    ['更新频率', plan.frequency],
    ['更新方式', plan.updateMode],
    ['可配置项', plan.configuration],
    ...(plan.other ? [['其他约定', plan.other]] : []),
  ] as const;
  return [
    `我把「**${escapeCell(plan.name)}**」的方案整理好了。`,
    '',
    '| 项目 | 方案 |',
    '| --- | --- |',
    ...rows.map(([label, value]) => `| ${label} | ${escapeCell(value!)} |`),
    '',
    '这样可以吗？回复「OK」我就开始开发，想改哪里也可以直接告诉我。',
  ].join('\n');
}

// Change only when the home walkthrough itself changes, not on every build.
export const HOME_GUIDE_VERSION = 'knowledge-memory-home-v1';

/** Dashboard tiles are separate from in-conversation WidgetMessageMetadata. */
// Label, default width, minimum width, minimum rows, initial rows.
// Widths are twelfths of the content area. One row is the compact quota card.
export const HOME_WIDGETS = {
  today: ['今日用量', 4, 4, 2, 2],
  week: ['本周用量', 4, 4, 2, 2],
  all: ['累计用量', 4, 4, 2, 2],
  history: ['用量历史', 8, 6, 4, 4],
  models: ['按模型统计', 4, 4, 3, 4],
  quota: ['本周额度', 12, 6, 1, 1],
  users: ['按用户统计', 6, 6, 4, 6],
  activity: ['实时活动', 6, 6, 5, 6],
  pending: ['待我处理', 4, 4, 2, 4],
  recent: ['最近对话', 4, 4, 2, 4],
  running: ['正在运行', 4, 4, 2, 4],
  next: ['下次执行', 4, 4, 2, 4],
} as const;
// New studios pin this version in session context. The visible opening and
// the assistant's reference for short replies must agree across reloads.
export const HOME_WIDGET_INTRO_V1 = [
  '你好，我是 **Disco 控件助手**。我们一起做个主页控件吧！',
  '你只要告诉我想看什么，比如**每周运动看板**、**世界时钟**，或是你自己的想法。',
  '我们先聊聊用法，必要时我会画几张示意图给你挑。你确认方案表后我再开发。试用满意了，再**发布到控件库**，然后添加到主页。',
  '**你想做个什么样的控件？**',
].join('\n\n');

export type HomeBuiltin = keyof typeof HOME_WIDGETS;
// v1 desktops omitted height and used fixed to opt out of row expansion.
export type HomeTile = {
  id: string;
  width: number;
  height?: number;
  fixed?: boolean;
  /** Keep an intentional row break even if the preceding row has room. */
  rowStart?: boolean;
};
export const HOME_ROW_PX = 60;
export const HOME_MAX_ROWS = 20;
const limits = (id: string) =>
  Object.hasOwn(HOME_WIDGETS, id) ? HOME_WIDGETS[id as HomeBuiltin] : (['', 6, 4, 2, 4] as const);
export const minHomeRows = (id: string) => limits(id)[3];
export const homeRows = (tile: HomeTile) => tile.height ?? limits(tile.id)[4];
export const defaultHomeTiles = (): HomeTile[] =>
  (['today', 'week', 'all', 'history', 'models', 'quota', 'users', 'activity'] as const).map(
    (id) => ({ id, width: HOME_WIDGETS[id][1] })
  );
export function homeWidths(id: string): number[] {
  return [4, 6, 8, 12].filter((n) => n >= limits(id)[2]);
}

export type HomeWidgetPlan = {
  key: string;
  name: string;
  cron: string;
  paused?: boolean;
  request?: { url: string; method: 'GET' | 'POST'; body?: string };
  prompt?: string;
  /** Refresh a declared account query before analysis, or use an owner-scoped
   * scheduled conversation for work that requires ordinary session tools. */
  source?: HomeAccountSource;
  agent?: boolean;
};
/** Only access and timing, never script bodies, keys or private prompts. */
export type WidgetExecution = {
  initialSource?: HomeAccountSource;
  source?: HomeWidgetDefinition['source'];
  timezone?: string;
  plans: Array<
    Pick<HomeWidgetPlan, 'cron' | 'paused' | 'source' | 'agent'> & {
      model: boolean;
      request?: Pick<NonNullable<HomeWidgetPlan['request']>, 'url' | 'method'>;
    }
  >;
};
export type HomeWidgetUsage = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
};
export type HomeWidgetRun = {
  at: number;
  startedAt?: number;
  durationMs?: number;
  state: 'running' | 'done' | 'failed' | 'skipped';
  message?: string;
  summary?: string;
  output?: string;
  usage?: HomeWidgetUsage;
};
export type ChatRebuild = {
  token: string;
  count: number;
  low: number;
  high: number;
};
export type HomeWidgetTarget = {
  rebuild?: ChatRebuild;
  id: string;
  action: string;
  widgetName?: string;
  digest: string;
  hidden: boolean;
  pausedByRemoval: boolean;
  runs: HomeWidgetRun[];
  lastInput?: string;
};
/** Data projected in the account VM, never a reference to host objects. */
export type HomeWidgetView = {
  props?: unknown;
  value?: string | number;
  unit?: string;
  text?: string;
  chart?: 'bar' | 'line';
  points?: { label: string; value: number }[];
  rows?: { label: string; value: string | number }[];
};
/** Read-only daily aggregates. The authenticated request determines the owner. */
export type HomeConversationSource = {
  kind: 'conversations';
  days: number;
  timezone: string;
  metric: 'characters' | 'messages' | 'sessions';
};
// Only declarative selectors cross the wire. Identities and physical paths
// are always resolved by the server from the authenticated account.
export type HomeAccountSource = {
  kind: 'account';
  timezone: string;
  days?: number;
  terms?: string[];
  title?: string;
} & (
  | { from: 'chats'; role?: 'user' | 'assistant'; archived?: boolean }
  | { from: 'sessions' | 'agents' | 'schedules' | 'usage' }
  | { from: 'datasets' | 'uploads' | 'knowledge' | 'files'; target?: string }
);
export type HomeWidgetDefinition = {
  /** Stateless view function evaluated in a separate, bounded QuickJS worker. */
  ui?: string;
  source?: HomeConversationSource | HomeAccountSource;
  name: string;
  dataset: string;
  render: string;
  run: string;
  plans: HomeWidgetPlan[];
};
export type HomeWidget = HomeWidgetDefinition & {
  rebuild?: ChatRebuild & { action: string };
  id: string;
  messages: { role: 'user' | 'assistant'; text: string }[];
  view?: HomeWidgetView;
  error?: string;
  authorized?: string[];
};
// A data change stays in the editor until the user saves. The base revision
// protects a scheduled sync that finishes between the assistant turn and save.
export type HomeWidgetDataEdit = { data: unknown; base: string };
export type HomeDesktop = {
  scheduleRevision?: string;
  revision: string;
  tiles: HomeTile[];
  widgets: HomeWidget[];
  datasets: string[];
};
export type HomeDraft = Pick<HomeDesktop, 'revision' | 'scheduleRevision' | 'tiles' | 'widgets'> & {
  timezone: string;
  /** Private data changes reviewed in the dashboard preview. */
  importBases?: Record<string, string>;
  imports: Record<string, unknown>;
  credentials: Record<string, string>;
};

/** Full transcript belongs to the normal Session. These are only the rendered draft and its revision. */
export type HomeWidgetStudio = {
  id: string;
  revision: string;
  previous?: string;
  widget?: HomeWidget;
  edit?: HomeWidgetDataEdit;
  authorize?: string;
  box: { width: number; height: number };
};
