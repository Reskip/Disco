import { isUploadRef } from '@disco/core/types';
import {
  type DiscoClient,
  parseUploadAttachmentPrompt,
  type ReactiveSessionState,
} from '@disco-live/client';
import { useMemo } from 'react';
import { useSharedReactiveSession } from '../../hooks/useSharedReactiveSession';
import { AuthenticatedImage } from '../AuthenticatedImage';

// Use only delivered assistant attachments from this exact studio. Never treat
// a user's reference, prose URL or tool invocation as a completed proposal.
export function latestDesigns(state: ReactiveSessionState | null, sid: string) {
  if (!state || state.sessionId !== sid) return [];
  for (let i = state.tasks.length - 1; i >= 0; i--) {
    const messages = state.messagesByTask.get(state.tasks[i].task_id) ?? [];
    const images = new Map<string, string>();
    for (const { role, content } of messages) {
      if (role !== 'assistant') continue;
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
            : '';
      if (!text.includes('upl_')) continue;
      for (const file of parseUploadAttachmentPrompt(text).attachments) {
        if (file.mimeType.toLowerCase().startsWith('image/') && isUploadRef(file.ref))
          images.set(file.ref, file.filename);
      }
    }
    if (images.size) return [...images].map(([ref, filename]) => ({ ref, filename }));
  }
  return [];
}

export function useWidgetDesigns(client: DiscoClient | null, sid: string) {
  const { state } = useSharedReactiveSession(client, sid, {
    reactiveOptions: { taskHydration: 'eager', messageView: 'conversation' },
  });
  return useMemo(() => latestDesigns(state, sid), [state, sid]);
}

export function WidgetDesigns({
  images,
  selected,
}: {
  images: ReturnType<typeof latestDesigns>;
  selected?: string;
}) {
  const focused = selected && selected !== 'all';
  return (
    <section className="studio-proposals" data-photo-group="" aria-label="方案示意图">
      {images.map(({ ref, filename }, index) => {
        const label = images.length > 1 ? String.fromCharCode(65 + index) : '';
        return (
          <figure
            key={ref}
            className={focused ? (selected === ref ? 'is-focused' : 'is-inactive') : ''}
          >
            {!focused && label && <figcaption>{label}</figcaption>}
            <AuthenticatedImage uploadRef={ref} filename={filename} />
          </figure>
        );
      })}
    </section>
  );
}
