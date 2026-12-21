import { createHash } from 'node:crypto';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type {
  KnowledgeOwner,
  VoiceRecording,
  VoiceRecordingDetail,
  VoiceRecordingList,
  VoiceReviewFlags,
  VoiceTopicSearchResult,
} from '@disco/core/types';
import { OpenVikingClient } from '../knowledge/openviking.js';
import { readKnowledgeConfig } from '../knowledge/runtime.js';
import { publicDetail, publicList } from './public-data.js';
import { ownsVoice, VoiceHttpError, type VoiceRuntime } from './runtime.js';

interface Source {
  id: string;
  utteranceId: string;
  recordingId: string;
  date: string;
  startAt: string;
  endAt: string;
  conversationId: string;
  startSeconds: number;
  cameraName: string;
  text: string;
  person: string;
  review?: VoiceReviewFlags;
}
export interface VoiceTopicModel {
  run(owner: KnowledgeOwner, document: object): Promise<unknown>;
  stop(): Promise<void>;
}
const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v);

function conversations(recordings: VoiceRecording[]) {
  const groups: VoiceRecording[][] = [];
  let end = 0;
  let day = '';
  for (const row of [...recordings].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
    const start = Date.parse(row.startedAt);
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(row.durationSeconds) ||
      row.durationSeconds <= 0
    )
      throw new VoiceHttpError(502, '录音时间无效');
    const date = new Date(start + 8 * 3600_000).toISOString().slice(0, 10);
    if (!groups.length || date !== day || start - end > 60_000) {
      groups.push([]);
      end = 0;
    }
    groups[groups.length - 1].push(row);
    end = Math.max(end, start + row.durationSeconds * 1000);
    day = date;
  }
  return new Map(groups.flatMap((group) => group.map((row) => [row.id, group] as const)));
}

/** The model plans queries and selects evidence; all archive reads stay in this household scope. */
export class VoiceTopicSearch {
  private readonly active = new Set<string>();
  constructor(
    private readonly worker: VoiceRuntime,
    private readonly model?: VoiceTopicModel
  ) {}

  async search(owner: KnowledgeOwner, rawQuery: unknown): Promise<VoiceTopicSearchResult> {
    if (!ownsVoice(this.worker.config, owner.tenantId, owner.userId))
      throw new VoiceHttpError(404, '语音档案未开放');
    if (
      typeof rawQuery !== 'string' ||
      !rawQuery.trim() ||
      rawQuery.length > 500 ||
      rawQuery.includes('\0')
    )
      throw new VoiceHttpError(400, '请输入不超过 500 字的谈话主题');
    if (!this.model) throw new VoiceHttpError(503, '智能检索尚未配置');
    const key = JSON.stringify(owner);
    if (this.active.has(key)) throw new VoiceHttpError(429, '正在检索，请稍候');
    this.active.add(key);
    try {
      const query = rawQuery.trim();
      const context = {
        query,
        currentDate: new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10),
        timezone: 'Asia/Shanghai',
      };
      const recordings = new Map<string, VoiceRecording>();
      let truncated = false;
      const retrieve = async (terms: string[]) => {
        for (let i = 0; i < terms.length; i += 4) {
          const pages = await Promise.all(
            terms.slice(i, i + 4).map(async (term) => {
              const params = new URLSearchParams({ q: term, has_text: 'true', limit: '100' });
              return publicList(
                await this.worker.json(`/v1/recordings?${params}`)
              ) as unknown as VoiceRecordingList;
            })
          );
          for (const page of pages) {
            if (!Array.isArray(page.items) || !Number.isSafeInteger(page.total))
              throw new VoiceHttpError(502, '检索结果无效');
            truncated ||= page.total > page.items.length;
            for (const row of page.items) {
              if (!id(row.id)) throw new VoiceHttpError(502, '检索来源无效');
              recordings.set(row.id, row);
            }
          }
        }
      };
      const keyword =
        /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(query) ||
        (/^[\u3400-\u9fff]{1,8}$/.test(query) &&
          !/(昨天|今天|明天|前天|去年|今年|上周|上月|最近|之前|哪些|什么|怎么|是否|聊过|时候|吗|呢)/.test(
            query
          ));
      if (keyword) await retrieve([query]);
      // Exact short keywords hit the local index first; natural language and
      // zero-hit keywords still get synonym planning. Never a third model call.
      if (!recordings.size) {
        const plan = object(await this.model.run(owner, { mode: 'plan', ...context }));
        if (
          !Array.isArray(plan.terms) ||
          !plan.terms.length ||
          plan.terms.length > 8 ||
          plan.terms.some(
            (term) =>
              typeof term !== 'string' || !term.trim() || term.length > 60 || term.includes('\0')
          )
        )
          throw new VoiceHttpError(502, '检索计划暂时不可用，请重试');
        await retrieve([...new Set((plan.terms as string[]).map((term) => term.trim()))]);
      }
      const chosen = [...recordings.values()]
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, 80);
      truncated ||= recordings.size > chosen.length;
      const contextual = chosen.length
        ? (publicList(
            await this.worker.json(
              `/v1/recordings?${new URLSearchParams({ context_for: chosen.map((row) => row.id).join(',') })}`
            )
          ) as unknown as VoiceRecordingList)
        : { items: [], total: 0 };
      if (
        !Array.isArray(contextual.items) ||
        !Number.isSafeInteger(contextual.total) ||
        contextual.items.some((row) => !id(row.id))
      )
        throw new VoiceHttpError(502, '检索上下文无效');
      truncated ||= contextual.total > contextual.items.length;
      const contextRows = [
        ...new Map([...chosen, ...contextual.items].map((row) => [row.id, row])).values(),
      ];
      const groups = conversations(contextRows);
      // Matching clips take priority within the transcript budget; neighboring
      // clip metadata remains complete for opening the conversation player.
      const detailRows = [...chosen, ...contextRows.filter((row) => !recordings.has(row.id))].slice(
        0,
        80
      );
      truncated ||= contextRows.length > detailRows.length;
      const sources: Source[] = [];
      const reviewTopics: Array<{ text: string; sourceIds: string[] }> = [];
      let bytes = 0;
      for (let i = 0; i < detailRows.length; i += 4) {
        const details = await Promise.all(
          detailRows.slice(i, i + 4).map(async (row) => {
            const detail = publicDetail(
              await this.worker.json(`/v1/recordings/${row.id}`)
            ) as unknown as VoiceRecordingDetail;
            if (detail.recording.id !== row.id || !Array.isArray(detail.utterances))
              throw new VoiceHttpError(502, '检索来源无效');
            return detail;
          })
        );
        for (const detail of details) {
          reviewTopics.push(...(detail.reviewTopics ?? []));
          for (const utterance of detail.utterances) {
            if (
              !id(utterance.id) ||
              utterance.recordingId !== detail.recording.id ||
              typeof utterance.text !== 'string' ||
              !Number.isFinite(utterance.startSeconds) ||
              utterance.startSeconds < 0 ||
              !Number.isFinite(utterance.endSeconds) ||
              utterance.endSeconds < utterance.startSeconds ||
              utterance.endSeconds > detail.recording.durationSeconds
            )
              throw new VoiceHttpError(502, '检索来源无效');
            if (!utterance.text.trim()) continue;
            const stamp = Date.parse(detail.recording.startedAt) + utterance.startSeconds * 1000;
            if (!Number.isFinite(stamp)) throw new VoiceHttpError(502, '录音时间无效');
            const source: Source = {
              id: utterance.id,
              utteranceId: utterance.id,
              recordingId: detail.recording.id,
              date: new Date(stamp + 8 * 3600_000).toISOString().slice(0, 10),
              startAt: new Date(stamp).toISOString(),
              endAt: new Date(
                Date.parse(detail.recording.startedAt) + utterance.endSeconds * 1000
              ).toISOString(),
              conversationId: groups.get(detail.recording.id)?.[0].id ?? detail.recording.id,
              startSeconds: utterance.startSeconds,
              cameraName: detail.recording.cameraName,
              text: utterance.displayText ?? utterance.text,
              person: utterance.person,
              ...(utterance.review ? { review: utterance.review } : {}),
            };
            const size = Buffer.byteLength(JSON.stringify(source));
            if (bytes + size > 48_000) {
              truncated = true;
              continue;
            }
            sources.push(source);
            bytes += size;
          }
        }
      }
      const coverage = {
        searchedRecordings: detailRows.length,
        matchedUtterances: sources.length,
        truncated,
      };
      if (!sources.length)
        return {
          status: 'empty',
          answer: '当前转写中未找到可引用的相关谈话。',
          items: [],
          coverage,
        };
      const sourceIds = new Set(sources.map((source) => source.id));
      let topicBytes = 0;
      const topicKeys = new Set<string>();
      const supportedTopics = reviewTopics.filter((topic) => {
        const encoded = JSON.stringify(topic);
        if (
          topicKeys.has(encoded) ||
          !topic.sourceIds.every((id) => sourceIds.has(id)) ||
          topicBytes + Buffer.byteLength(encoded) > 8000
        )
          return false;
        topicKeys.add(encoded);
        topicBytes += Buffer.byteLength(encoded);
        return true;
      });
      const result = object(
        await this.model.run(owner, {
          mode: 'answer',
          ...context,
          sources,
          reviewTopics: supportedTopics,
        })
      );
      if (
        typeof result.answer !== 'string' ||
        !result.answer.trim() ||
        result.answer.length > 1600 ||
        !Array.isArray(result.items) ||
        result.items.length > 20
      )
        throw new VoiceHttpError(502, '智能检索结果不完整，请重试');
      const byId = new Map(sources.map((source) => [source.id, source]));
      const merged = new Map<
        number,
        { sources: Source[]; summaries: Set<string>; legacy: boolean }
      >();
      let itemKey = 0;
      for (const rawItem of result.items) {
        const item = object(rawItem);
        // Keep the old single-source response readable during a rolling script upgrade.
        const sourceIds = Array.isArray(item.sourceIds) ? item.sourceIds : [item.sourceId];
        const selected = sourceIds.map((sourceId) =>
          typeof sourceId === 'string' ? byId.get(sourceId) : undefined
        );
        if (
          !selected.length ||
          selected.length > 200 ||
          selected.some((source) => !source) ||
          typeof item.summary !== 'string' ||
          !item.summary.trim() ||
          item.summary.length > 600
        )
          throw new VoiceHttpError(502, '智能检索来源校验失败，请重试');
        const cited = selected as Source[];
        const source = cited[0];
        if (
          cited.some(
            (other) => other.conversationId !== source.conversationId || other.date !== source.date
          )
        )
          throw new VoiceHttpError(502, '智能检索来源跨越了不同对话，请重试');
        const legacy = !Array.isArray(item.sourceIds);
        const overlapping = [...merged.entries()].filter(
          ([, group]) =>
            group.sources[0].conversationId === source.conversationId &&
            group.sources[0].date === source.date &&
            ((legacy && group.legacy) ||
              group.summaries.has(item.summary as string) ||
              group.sources.some((row) => cited.some((citation) => citation.id === row.id)))
        );
        const existing = { sources: [] as Source[], summaries: new Set<string>(), legacy };
        for (const [key, group] of overlapping) {
          existing.sources.push(...group.sources);
          for (const summary of group.summaries) existing.summaries.add(summary);
          existing.legacy &&= group.legacy;
          merged.delete(key);
        }
        existing.sources.push(...cited);
        existing.summaries.add(item.summary.trim());
        merged.set(itemKey++, existing);
      }
      const items: VoiceTopicSearchResult['items'] = [...merged.values()].map((group) => {
        const cited = [
          ...new Map(group.sources.map((source) => [source.id, source])).values(),
        ].sort((a, b) => a.startAt.localeCompare(b.startAt));
        const source = cited[0];
        const playlist = groups.get(source.recordingId) ?? [];
        return {
          date: source.date,
          startAt: source.startAt,
          endAt: cited.reduce((last, row) => (row.endAt > last ? row.endAt : last), source.endAt),
          cameraName: [...new Set(cited.map((row) => row.cameraName))].join('、'),
          summary: [...group.summaries].join(' '),
          recordingId: source.recordingId,
          startSeconds: source.startSeconds,
          utteranceId: source.utteranceId,
          sourceIds: cited.map((row) => row.id),
          recordingIds: playlist.map((row) => row.id),
          recordings: playlist,
        };
      });
      items.sort((a, b) => a.startAt.localeCompare(b.startAt));
      return {
        status: items.length ? 'ready' : 'empty',
        answer: items.length ? result.answer.trim() : '当前转写中未找到可引用的相关谈话。',
        items,
        coverage,
      };
    } catch (error) {
      if (error instanceof VoiceHttpError) throw error;
      throw new VoiceHttpError(503, '智能检索暂时不可用，请稍后重试');
    } finally {
      this.active.delete(key);
    }
  }
  async stop() {
    await this.model?.stop();
  }
}

export async function configuredVoiceTopicSearch(worker: VoiceRuntime): Promise<VoiceTopicSearch> {
  try {
    const settings = (await readKnowledgeConfig()).openviking;
    if (!settings?.summary) return new VoiceTopicSearch(worker);
    const scriptPath = join(dirname(settings.summary.scriptPath), 'voice-topic-search.py');
    try {
      await access(scriptPath);
    } catch {
      return new VoiceTopicSearch(worker);
    }
    const client = new OpenVikingClient({
      baseUrl: settings.baseUrl,
      resolveIdentity: () => undefined,
      summary: { ...settings.summary, scriptPath },
      summaryTimeoutMs: 180_000,
    });
    return new VoiceTopicSearch(worker, {
      run: async (owner, document) => {
        const content = JSON.stringify(document);
        const hash = createHash('sha256').update(content).digest('hex');
        const result = await client.summarizeContent(owner, { id: `voice-topic-${hash}`, content });
        if ('pending' in result) throw new VoiceHttpError(503, '智能检索仍在整理，请重试');
        return JSON.parse(result.overview) as unknown;
      },
      stop: () => client.cancelPending(),
    });
  } catch {
    return new VoiceTopicSearch(worker);
  }
}
