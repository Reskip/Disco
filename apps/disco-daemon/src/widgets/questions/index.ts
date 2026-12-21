import { BadRequest } from '@disco/core/feathers';
import type { QuestionsParams, QuestionsResult } from '@disco/core/types';
import { z } from 'zod';
import { executionSchema } from '../../home-widgets/execution.js';
import { registerWidget, type WidgetRegistryEntry } from '../registry.js';

export const questionsParamsSchema = z
  .object({
    questions: z
      .array(
        z
          .object({
            id: z
              .string()
              .regex(/^[a-zA-Z0-9_-]{1,64}$/u)
              .refine((id) => !Object.hasOwn(Object.prototype, id), 'Reserved question ID'),
            question: z.string().trim().min(1).max(2000),
            header: z.string().trim().min(1).max(40).optional(),
            options: z
              .array(
                z
                  .object({
                    label: z.string().trim().min(1).max(200),
                    description: z.string().trim().max(500).optional(),
                  })
                  .strict()
              )
              .max(6)
              .optional(),
            multiSelect: z.boolean().optional(),
          })
          .strict()
      )
      .min(1)
      .max(3),
  })
  .strict()
  .superRefine(({ questions }, ctx) => {
    if (new Set(questions.map((q) => q.id)).size !== questions.length) {
      ctx.addIssue({ code: 'custom', message: 'Question IDs must be unique' });
    }
    for (const question of questions) {
      const options = question.options ?? [];
      if (new Set(options.map((option) => option.label)).size !== options.length) {
        ctx.addIssue({ code: 'custom', message: 'Option labels must be unique' });
      }
    }
  });

const field = z.string().trim().min(1);
const detail = field.max(300);
const planFields = z
  .object({
    name: z.string().trim().min(1).max(48).describe('控件名称'),
    autoUpdate: z
      .boolean()
      .describe('数据是否会自动更新。一次性、手动或静态为 false，在频率栏写明具体触发条件'),
    style: detail.describe('选定的外观、布局和关键交互，不能只写方案编号'),
    customPalette: detail
      .describe(
        '仅当用户明确指定了不同配色时，原意写明颜色和适用部位。默认省略，跟随 Disco 主题，不主动询问'
      )
      .optional(),
    source: detail.describe('数据来自哪里，含用户选定的范围和限制'),
    initial: detail.describe('首次加载多少数据，从何时开始，或无需历史数据'),
    frequency: detail.describe(
      '数据同步的间隔、时刻或触发条件。区分后台、仅打开时、手动和仅首次。纯本地交互写无需同步，动画帧率和计时放到样式与交互'
    ),
    updateMode: detail.describe('全量、增量或无需同步，如何处理原有结果'),
    configuration: detail.describe('可改哪些内容，在哪里、如何改。没有可配置项则说明'),
    other: detail.describe('仅补充本次需要确认的口径、限制或预计每日 Token 等').optional(),
  })
  .strict();

// Read the original free-text confirmations as well as today's reviewed settings.
// The chat table can contain more text than the individual fields entered by the tool.
export const widgetPlanSchema = planFields.extend({
  source: field.max(32000),
  initial: field.max(4096),
  frequency: field.max(2048),
  updateMode: field.max(640),
  execution: executionSchema.optional(),
});
export const newWidgetPlan = planFields
  .omit({ autoUpdate: true })
  .extend({ execution: executionSchema });

export const approvePlan = '确认并开始开发';
export const revisePlan = '修改方案';

export function planQuestions(
  widgetPlan: NonNullable<QuestionsParams['widgetPlan']>
): QuestionsParams {
  return {
    widgetPlan,
    questions: [
      {
        id: 'widget_plan',
        question: '确认控件方案',
        options: [{ label: approvePlan }, { label: revisePlan }],
      },
    ],
  };
}

export const questionsSubmitSchema = z
  .object({
    answers: z.record(
      z.string(),
      z
        .object({
          selected: z.array(z.string().max(200)).max(6),
          text: z.string().trim().max(6000),
        })
        .strict()
    ),
  })
  .strict();

export const questionsWidget: WidgetRegistryEntry<
  QuestionsParams,
  QuestionsResult,
  QuestionsResult
> = {
  type: 'questions',
  schemaVersion: 1,
  paramsSchema: questionsParamsSchema.safeExtend({ widgetPlan: widgetPlanSchema.optional() }),
  submitSchema: questionsSubmitSchema,
  buildResultMeta: (result) => result,
  applySubmit: async (_ctx, result, params) => {
    if (params.widgetPlan) {
      const answer = result.answers.widget_plan;
      const choice = answer?.selected[0];
      if (
        !answer ||
        (choice !== approvePlan && choice !== revisePlan) ||
        (choice === approvePlan ? !!answer.text.trim() : !answer.text.trim())
      ) {
        throw new BadRequest('请确认这份方案，或填写想修改的内容。');
      }
    }
    const expected = new Set(params.questions.map((question) => question.id));
    if (
      Object.keys(result.answers).length !== expected.size ||
      Object.keys(result.answers).some((id) => !expected.has(id))
    ) {
      throw new BadRequest('请回答本次提出的全部问题。');
    }
    for (const question of params.questions) {
      const answer = result.answers[question.id];
      const allowed = new Set((question.options ?? []).map((option) => option.label));
      if (
        !answer ||
        (!answer.selected.length && !answer.text.trim()) ||
        (!question.multiSelect && answer.selected.length > 1) ||
        new Set(answer.selected).size !== answer.selected.length ||
        answer.selected.some((label) => !allowed.has(label))
      ) {
        throw new BadRequest('请选择有效选项或填写自己的答案。');
      }
    }
  },
  buildAutoResumePrompt: (result, params) =>
    `[Disco] 用户已回答本次问题，请依据以下回答继续原任务。回答只针对对应问题，不是对其他操作的授权。\n${JSON.stringify(
      params.questions.map((question) => ({
        question: question.question,
        selected: result.answers[question.id]?.selected ?? [],
        answer: result.answers[question.id]?.text ?? '',
      })),
      null,
      2
    )}`,
  buildDismissedPrompt: () =>
    '[Disco] 用户跳过了本次提问，没有选择任何选项，也没有提供批准。请继续可独立完成的工作；不要假定答案或立即重复提问。',
};

export function registerQuestionsWidget(): void {
  registerWidget(questionsWidget);
}
