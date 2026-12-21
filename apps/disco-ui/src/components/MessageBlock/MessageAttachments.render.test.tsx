import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WidgetStudioContext } from '../../contexts/WidgetStudioContext';
import { clearAuthenticatedUploadCache } from '../../hooks/useAuthenticatedUpload';
import { MessageAttachments } from './MessageAttachments';

afterEach(() => {
  clearAuthenticatedUploadCache();
  vi.unstubAllGlobals();
});

describe('MessageAttachments rendering', () => {
  it('shares only the thumbnail request across message remounts', async () => {
    let finishFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      (_url: string) =>
        new Promise<Response>((resolve) => {
          finishFetch = resolve;
        })
    );
    const createObjectURL = vi.fn(() => 'blob:shared-upload');
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL,
        revokeObjectURL: vi.fn(),
      })
    );

    const attachment = {
      uploadRef: 'upl_00000000-0000-4000-8000-000000000003',
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      sizeLabel: '1.2 MiB',
    };
    const first = render(<MessageAttachments attachments={[attachment]} />);
    first.unmount();
    render(<MessageAttachments attachments={[attachment]} />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[0]?.[0]).toMatch(/\/thumbnail$/);
    finishFetch(new Response(new Blob(['image bytes'], { type: 'image/jpeg' }), { status: 200 }));

    expect(await screen.findByRole('img', { name: 'photo.jpg' })).toHaveAttribute(
      'src',
      'blob:shared-upload'
    );
    expect(screen.getByRole('button', { name: '下载 photo.jpg' })).toBeEnabled();
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledOnce());
  });

  it('delivers four individually accessible proposals in order', () => {
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        disconnect() {}
      }
    );
    const { container } = render(
      <WidgetStudioContext.Provider value>
        <MessageAttachments
          assistant
          attachments={['A', 'B', 'C', 'D'].map((name, i) => ({
            uploadRef: `upl_00000000-0000-4000-8000-00000000000${i}`,
            filename: `${name}.png`,
            mimeType: 'image/png',
            sizeLabel: '900 KiB',
          }))}
        />
      </WidgetStudioContext.Provider>
    );
    const choices = container.querySelectorAll('.disco-image-option');
    expect(
      [...choices].map((choice) => choice.querySelector('.studio-image-letter')?.textContent)
    ).toEqual(['A', 'B', 'C', 'D']);
    for (const name of ['A', 'B', 'C', 'D']) {
      expect(screen.getByRole('button', { name: `查看原图 ${name}.png` })).toBeEnabled();
    }
  });

  it('switches mixed-aspect photos inline without downloading originals, then returns to the viewed photo', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    let n = 0;
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn(() => `blob:rail-${n++}`),
        revokeObjectURL: vi.fn(),
      })
    );
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(new Blob(['small'], { type: 'image/jpeg' }), { status: 200 })
    );
    vi.stubGlobal('fetch', fetchMock);
    const pictures = ['竖图', '对照', '宽幅', '细节'].map((name, i) => ({
      uploadRef: `upl_00000000-0000-4000-8000-00000000000${i}`,
      filename: `${name}.jpg`,
      mimeType: 'image/jpeg',
      sizeLabel: '600 KB',
    }));
    const { container } = render(
      <div data-photo-group="">
        <MessageAttachments
          assistant
          attachments={[
            ...pictures,
            {
              uploadRef: 'upl_doc',
              mimeType: 'application/octet-stream',
              filename: '编辑.psd',
              sizeLabel: '2 MB',
            },
          ]}
        />
      </div>
    );
    const first = screen.getByRole('button', { name: /第 1 张/ });
    const second = screen.getByRole('button', { name: /第 2 张/ });
    expect(first).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '下载 编辑.psd' })).toBeEnabled();
    expect(await screen.findByRole('img', { name: '竖图.jpg' })).toBeVisible();
    fireEvent.click(second);
    expect(second).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(second, { key: 'End' });
    expect(screen.getByRole('button', { name: /第 4 张/ })).toHaveFocus();
    fireEvent.click(second);
    const active = await screen.findByRole('img', { name: '对照.jpg' });
    Object.defineProperties(active, {
      naturalWidth: { value: 640 },
      naturalHeight: { value: 280 },
    });
    fireEvent.load(active);
    expect(active.closest('.disco-message-gallery')).toHaveStyle({ '--photo-width': '100%' });
    expect(container.querySelectorAll('.disco-message-attachment-image')).toHaveLength(1);
    expect(fetchMock.mock.calls.every(([url]) => url.endsWith('/thumbnail'))).toBe(true);
    fireEvent.click(active);
    expect(await screen.findByText('2 / 4')).toBeVisible();
    await waitFor(() =>
      expect(fetchMock.mock.calls.at(-1)?.[0]).toContain(`${pictures[1].uploadRef}/content`)
    );
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(await screen.findByText('3 / 4')).toBeVisible();
    fireEvent.click(screen.getByLabelText('关闭预览'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /第 3 张/ })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
    );
    expect(await screen.findByRole('img', { name: '宽幅.jpg' })).toBeVisible();
  });

  it('renders published PDF, audio, video, and ordinary files with native actions', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(new Blob(['bytes'], { type: 'application/octet-stream' }), { status: 200 })
    );
    let objectUrlIndex = 0;
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: vi.fn(() => `blob:published-${++objectUrlIndex}`),
        revokeObjectURL: vi.fn(),
      })
    );

    render(
      <MessageAttachments
        attachments={[
          {
            uploadRef: 'upl_pdf',
            filename: '报告.pdf',
            mimeType: 'application/pdf',
            sizeLabel: '2 MiB',
          },
          {
            uploadRef: 'upl_audio',
            filename: '说明.mp3',
            mimeType: 'audio/mpeg',
            sizeLabel: '3 MiB',
          },
          {
            uploadRef: 'upl_video',
            filename: '演示.mp4',
            mimeType: 'video/mp4',
            sizeLabel: '8 MiB',
          },
          {
            uploadRef: 'upl_code',
            filename: 'answer.py',
            mimeType: 'text/x-python',
            sizeLabel: '1 KiB',
          },
        ]}
      />
    );

    expect(await screen.findByRole('button', { name: '打开 报告.pdf' })).toBeVisible();
    expect(screen.getByRole('button', { name: '播放 说明.mp3' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '播放 演示.mp4' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '下载 answer.py' })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fireEvent.click(screen.getByRole('button', { name: '下载 answer.py' }));
    await waitFor(() => expect(clicked).toHaveBeenCalledOnce());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '播放 说明.mp3' }));
    await waitFor(() => expect(screen.getByLabelText('播放 说明.mp3')).toHaveAttribute('controls'));
    expect(screen.getByLabelText('播放 说明.mp3')).toHaveAttribute('preload', 'none');
    fireEvent.click(screen.getByRole('button', { name: '播放 演示.mp4' }));
    await waitFor(() => expect(screen.getByLabelText('播放 演示.mp4')).toHaveAttribute('controls'));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole('button', { name: '下载 报告.pdf' }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    clicked.mockRestore();
  });
});
