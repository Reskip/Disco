/** Allowlist worker metadata: future internal fields cannot become browser credentials. */
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function pick(value: unknown, keys: string[]): Record<string, unknown> {
  const source = object(value);
  return Object.fromEntries(keys.filter((key) => key in source).map((key) => [key, source[key]]));
}
function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
export function publicRecording(value: unknown) {
  const source = object(value);
  const errorMessage = ['submission_unknown', 'result_unknown'].includes(String(source.state))
    ? '处理结果尚未确认，请核查原云任务，暂不可重新提交'
    : source.state === 'submitted'
      ? '查询暂时失败，将继续查询原云任务'
      : '处理失败，请检查 NAS 服务状态后重试';
  return {
    ...pick(source, [
      'id',
      'cameraId',
      'cameraName',
      'startedAt',
      'endedAt',
      'durationSeconds',
      'state',
      'taskId',
      'createdAt',
      'utteranceCount',
      'captureSessionId',
      'sampleOffset',
      'sampleRate',
    ]),
    error: source.error ? errorMessage : null,
  };
}
export function publicUtterance(value: unknown) {
  const source = object(value);
  const review = object(source.review);
  return {
    ...pick(source, [
      'id',
      'recordingId',
      'startSeconds',
      'endSeconds',
      'text',
      'originalText',
      'person',
      'version',
      'speakerLocalId',
      'personId',
      'identitySource',
      'matchScore',
    ]),
    ...(typeof source.displayText === 'string' && source.displayText.length <= 20000
      ? { displayText: source.displayText }
      : {}),
    ...(['asr', 'manual', 'review'].includes(String(source.textSource))
      ? { textSource: source.textSource }
      : {}),
    ...(typeof review.uncertain === 'boolean' &&
    (typeof review.mediaLikely === 'boolean' || review.mediaLikely === null)
      ? { review: { uncertain: review.uncertain, mediaLikely: review.mediaLikely } }
      : {}),
  };
}
export function publicStatus(value: unknown) {
  const source = object(value);
  const capabilities = object(source.capabilities);
  return {
    enabled: true,
    capabilities: {
      capture: capabilities.capture === true,
      asr: capabilities.asr === true,
      speakerMatching: capabilities.speakerMatching === true,
    },
    cameras: items(source.cameras).map((camera) => ({
      ...pick(camera, ['id', 'name', 'desiredState', 'state', 'lastAudioAt']),
      error: object(camera).error ? '摄像头采集暂时不可用' : null,
    })),
    usage: pick(source.usage, ['date', 'submittedSeconds', 'actualSeconds']),
    queue: Object.fromEntries(
      Object.entries(object(source.queue)).filter(
        ([key, count]) =>
          /^[a-z_]{1,40}$/.test(key) &&
          typeof count === 'number' &&
          Number.isSafeInteger(count) &&
          count >= 0
      )
    ),
    speakerMatchingStatus: capabilities.speakerMatching === true ? 'ready' : 'unavailable',
  };
}
export function publicList(value: unknown) {
  const source = object(value);
  return { items: items(source.items).map(publicRecording), total: source.total };
}
export function publicDetail(value: unknown) {
  const source = object(value);
  return {
    recording: publicRecording(source.recording),
    utterances: items(source.utterances).map(publicUtterance),
    ...(Array.isArray(source.reviewTopics)
      ? { reviewTopics: publicReviewTopics(source.reviewTopics) }
      : {}),
  };
}
export function publicReviewTopics(value: unknown, maximumTopics = 1000) {
  return items(value)
    .slice(0, maximumTopics)
    .flatMap((raw) => {
      const topic = object(raw);
      if (
        typeof topic.text !== 'string' ||
        !topic.text.trim() ||
        topic.text.length > 600 ||
        !Array.isArray(topic.sourceIds) ||
        !topic.sourceIds.length ||
        topic.sourceIds.length > 200 ||
        topic.sourceIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
      )
        return [];
      return [{ text: topic.text, sourceIds: [...new Set(topic.sourceIds as string[])] }];
    });
}
export function publicControl(value: unknown) {
  return pick(value, ['commandId', 'cameraId', 'desiredState', 'acknowledged']);
}
export function publicSpeaker(value: unknown) {
  const color = object(value).color;
  return {
    ...pick(value, ['id', 'name', 'version', 'sampleCount', 'createdAt', 'updatedAt']),
    color: typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#64748B',
  };
}
export function publicSpeakers(value: unknown) {
  const source = object(value);
  return {
    available: source.available === true,
    items: items(source.items).map(publicSpeaker),
    message:
      source.available === true ? '声纹在 NAS 本地匹配' : '本地声纹模型尚未就绪，可手动修正人物',
  };
}
export function publicSpeakerReferences(value: unknown) {
  const source = object(value);
  return {
    speaker: publicSpeaker(source.speaker),
    items: items(source.items).map((sample) =>
      pick(sample, [
        'id',
        'recordingId',
        'startSeconds',
        'endSeconds',
        'cameraName',
        'recordedAt',
        'createdAt',
      ])
    ),
  };
}
export function publicActivity(value: unknown) {
  return { items: items(object(value).items).map((day) => pick(day, ['date', 'count'])) };
}
