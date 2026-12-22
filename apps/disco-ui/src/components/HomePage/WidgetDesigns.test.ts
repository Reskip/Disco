import { buildUploadAttachmentPrompt } from '@disco/core/types';
import type { ReactiveSessionState } from '@disco-live/client';
import { describe, expect, it } from 'vitest';
import { latestDesigns } from './WidgetDesigns';

const files = ['A', 'B', 'C', 'D'].map((name, i) => ({
  filename: name + '.png',
  ref: 'upl_01234567-1234-4567-8901-12345678901' + i,
  mimeType: 'image/png',
  size: 1024,
}));

function stateFor(content: unknown) {
  return {
    sessionId: 'studio',
    tasks: [{ task_id: 'old' }, { task_id: 'new' }, { task_id: 'pending' }],
    messagesByTask: new Map([
      ['old', [{ role: 'assistant', content: buildUploadAttachmentPrompt('', files.slice(0, 1)) }]],
      ['new', [{ role: 'assistant', content }]],
      [
        'pending',
        [
          { role: 'user', content: buildUploadAttachmentPrompt('', files.slice(2)) },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', text: buildUploadAttachmentPrompt('', files) }],
          },
          { role: 'assistant', content: 'https://example.org/not-an-image.png' },
        ],
      ],
    ]),
  } as unknown as ReactiveSessionState;
}

describe('widget proposals', () => {
  it('shows only the latest delivered images, preserving order across followups', () => {
    const state = stateFor([
      {
        type: 'text',
        text: buildUploadAttachmentPrompt('这四张', [
          ...files,
          files[0],
          { ...files[1], mimeType: 'text/plain', filename: 'notes.txt' },
        ]),
      },
    ]);
    expect(latestDesigns(state, 'studio').map((file) => file.filename)).toEqual([
      'A.png',
      'B.png',
      'C.png',
      'D.png',
    ]);
    expect(latestDesigns(state, 'other')).toEqual([]);
    expect(latestDesigns(null, 'studio')).toEqual([]);
  });

  it('keeps a previous single image intact when a new turn has no valid file', () => {
    const invalid = buildUploadAttachmentPrompt('', [{ ...files[1], ref: 'upl_invalid' }]);
    expect(latestDesigns(stateFor(invalid), 'studio').map((item) => item.filename)).toEqual([
      'A.png',
    ]);
  });
});
