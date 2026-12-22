import { useEffect, useState } from 'react';
import type { ImageTransfer } from '../../utils/imageTransfer';
import { dropView, readView, viewScope, writeView } from '../../utils/viewCache';
import { knowledgeApi } from './knowledgeApi';

type Illustration = { id: string; attachmentId: string };

export function useImageUrl({ id, attachmentId }: Illustration, enabled: boolean, large: boolean) {
  // Attachment IDs include the source digest. A new revision gets a new key.
  const key = 'wiki:image:' + JSON.stringify([id, attachmentId, large]);
  const scope = viewScope();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    key?: string;
    url?: string;
    failed?: boolean;
    progress?: ImageTransfer;
  }>({});
  useEffect(() => {
    if (!enabled) {
      setResult({});
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    const release = () => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    const active = () => !signal.aborted && scope === viewScope();
    const show = async (blob: Blob) => {
      url = URL.createObjectURL(blob);
      const candidate = new window.Image();
      candidate.src = url;
      await candidate.decode?.();
      if (active()) setResult({ key, url });
    };
    const load = async () => {
      try {
        const cached = scope ? await readView<Blob>(key) : undefined;
        if (!active()) return;
        if (cached instanceof Blob && cached.type === 'image/webp') {
          try {
            await show(cached);
            return;
          } catch {
            release();
            if (!active()) return;
            void dropView(key);
          }
        }
        const blob = large
          ? await knowledgeApi.preview(id, attachmentId, signal, true, (progress) => {
              if (active()) setResult({ key, progress });
            })
          : await knowledgeApi.preview(id, attachmentId, signal, false);
        if (!active()) return;
        // Keep the thumbnail in view until a real, decodable enlargement is ready.
        await show(blob);
        if (active()) void writeView(key, blob);
      } catch {
        release();
        if (active()) setResult({ key, failed: true });
      }
    };
    if (attempt) setResult({});
    void load();
    return () => {
      controller.abort();
      release();
    };
  }, [key, id, attachmentId, enabled, large, scope, attempt]);
  return {
    ...(enabled && result.key === key ? result : {}),
    retry: () => setAttempt((n) => n + 1),
  };
}
