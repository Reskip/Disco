import {
  AudioOutlined,
  DownloadOutlined,
  FileImageOutlined,
  FileOutlined,
  FilePdfOutlined,
  PlayCircleOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import {
  type FileCitationContentBlock,
  formatFileCitationLocator,
  formatUploadBytes,
  inferPublishedFileMimeType,
  isUploadRef,
  parseCodexFileCitations,
  replaceCodexFileCitations,
} from '@disco/core/types';
import type { ParsedUploadPromptAttachment } from '@disco-live/client';
import { parseUploadAttachmentPrompt } from '@disco-live/client';
import { Button, Flex, Spin, Typography, theme } from 'antd';
import type React from 'react';
import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { WidgetStudioContext } from '../../contexts/WidgetStudioContext';
import { useAuthenticatedUpload } from '../../hooks/useAuthenticatedUpload';
import { useInViewportOnce } from '../../hooks/useInViewportOnce';
import { useThemedMessage } from '../../utils/message';
import { AuthenticatedImage } from '../AuthenticatedImage';
import { usePhotoEntry } from '../PhotoViewer';
import { VisualizationCitation } from './VisualizationCitation';

export interface MessageAttachment extends Omit<ParsedUploadPromptAttachment, 'ref'> {
  uploadRef: string;
}

export interface ParsedMessageAttachments {
  attachments: MessageAttachment[];
  visibleText: string;
}

/**
 * Strip Disco's executor-only attachment preamble from the visible user text
 * while preserving the opaque refs needed for authenticated previews.
 */
export function parseMessageAttachments(content: string): ParsedMessageAttachments {
  const parsed = parseUploadAttachmentPrompt(content);
  return {
    attachments: parsed.attachments.map(({ ref, ...attachment }) => ({
      ...attachment,
      uploadRef: ref,
    })),
    visibleText: parsed.visibleText,
  };
}

export const MessageAttachmentItem: React.FC<{
  attachment: MessageAttachment;
  gallery?: boolean;
  onAspectRatio?: (ratio: number) => void;
}> = ({ attachment, gallery, onAspectRatio }) => {
  const { objectUrl, loading, load } = useAuthenticatedUpload(attachment.uploadRef);
  const { showError } = useThemedMessage();
  const [playing, setPlaying] = useState(false);
  const mimeType = attachment.mimeType.toLowerCase();
  const isImage = mimeType.startsWith('image/');
  const isPdf = mimeType === 'application/pdf';
  const isAudio = mimeType.startsWith('audio/');
  const isVideo = mimeType.startsWith('video/');

  const download = async () => {
    try {
      const upload = await load();
      const anchor = document.createElement('a');
      anchor.href = upload.objectUrl;
      anchor.download = attachment.filename;
      anchor.click();
    } catch {
      showError('文件加载失败，请重试');
    }
  };

  const openPdf = async () => {
    // Open in the click handler so an asynchronous download is not popup-blocked.
    const tab = window.open('about:blank', '_blank');
    if (tab) tab.opener = null;
    try {
      const upload = await load();
      if (tab) tab.location.replace(upload.objectUrl);
      else {
        const anchor = document.createElement('a');
        anchor.href = upload.objectUrl;
        anchor.download = attachment.filename;
        anchor.click();
      }
    } catch {
      tab?.close();
      showError('文件加载失败，请重试');
    }
  };

  const play = async () => {
    try {
      await load();
      setPlaying(true);
    } catch {
      showError('文件加载失败，请重试');
    }
  };

  const downloadButton = (
    <button
      type="button"
      aria-label={`下载 ${attachment.filename}`}
      title={`下载 ${attachment.filename}`}
      disabled={loading}
      onClick={() => void download()}
      className={isImage ? 'disco-message-image-download' : undefined}
    >
      {loading ? <Spin size="small" /> : <DownloadOutlined aria-hidden />}
    </button>
  );

  if (isImage) {
    return (
      <div className="disco-message-image-attachment">
        <AuthenticatedImage
          uploadRef={attachment.uploadRef}
          filename={attachment.filename}
          className="disco-message-attachment-image"
          gallery={gallery}
          onAspectRatio={onAspectRatio}
        />
        {downloadButton}
      </div>
    );
  }

  if (isAudio || isVideo) {
    return (
      <div
        className={isVideo ? 'disco-message-video-attachment' : 'disco-message-audio-attachment'}
      >
        <div className="disco-message-media-heading">
          {isVideo ? <VideoCameraOutlined aria-hidden /> : <AudioOutlined aria-hidden />}
          <span title={attachment.filename}>{attachment.filename}</span>
          {attachment.sizeLabel && <small>{attachment.sizeLabel}</small>}
          {downloadButton}
        </div>
        {playing && objectUrl ? (
          isVideo ? (
            // biome-ignore lint/a11y/useMediaCaption: User-provided media has no caption track metadata.
            <video
              src={objectUrl}
              controls
              autoPlay
              preload="none"
              aria-label={`播放 ${attachment.filename}`}
            />
          ) : (
            // biome-ignore lint/a11y/useMediaCaption: User-provided media has no caption track metadata.
            <audio
              src={objectUrl}
              controls
              autoPlay
              preload="none"
              aria-label={`播放 ${attachment.filename}`}
            />
          )
        ) : (
          <Button
            type="text"
            icon={<PlayCircleOutlined />}
            loading={loading}
            aria-label={`播放 ${attachment.filename}`}
            onClick={() => void play()}
          >
            点击播放
          </Button>
        )}
      </div>
    );
  }

  if (isPdf) {
    return (
      <div className="disco-message-document-attachment is-pdf">
        <FilePdfOutlined aria-hidden />
        <button
          type="button"
          className="disco-message-document-open"
          aria-label={`打开 ${attachment.filename}`}
          disabled={loading}
          onClick={() => void openPdf()}
        >
          <span title={attachment.filename}>{attachment.filename}</span>
          <small>{attachment.sizeLabel ? `PDF · ${attachment.sizeLabel}` : 'PDF'}</small>
        </button>
        {downloadButton}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="disco-message-file-attachment"
      aria-label={`下载 ${attachment.filename}`}
      disabled={loading}
      onClick={() => void download()}
    >
      <FileOutlined aria-hidden />
      <Typography.Text ellipsis>{attachment.filename}</Typography.Text>
      {attachment.sizeLabel && <small>{attachment.sizeLabel}</small>}
      {loading ? <Spin size="small" /> : <DownloadOutlined aria-hidden />}
    </button>
  );
};

export interface ParsedLegacyFileCitations {
  citations: FileCitationContentBlock[];
  visibleText: string;
  segments: Array<{ type: 'text'; text: string } | FileCitationContentBlock>;
}

function appendLegacyText(
  segments: Array<{ type: 'text'; text: string } | FileCitationContentBlock>,
  text: string
): void {
  if (!text) return;
  const previous = segments.at(-1);
  if (previous?.type === 'text') previous.text += text;
  else segments.push({ type: 'text', text });
}

/**
 * Historical assistant rows predate the structured content block. Recover a
 * staged upload ref from their completed Codex directive without trusting or
 * exposing the absolute path; the authenticated content endpoint remains the
 * ownership boundary.
 */
export function parseLegacyFileCitations(content: string): ParsedLegacyFileCitations {
  const parsed = parseCodexFileCitations(content);
  const citations = parsed.map((citation): FileCitationContentBlock => {
    const normalized = citation.path.replaceAll('\\', '/');
    const match = normalized.match(/\/\.disco\/session-staging\/[^/]+\/(upl_[^/]+)\/(.+)$/u);
    const filename = match?.[2]?.split('/').at(-1) || normalized.split('/').at(-1) || '文件';
    const uploadRef = match?.[1] && isUploadRef(match[1]) ? match[1] : undefined;
    return {
      type: 'file_citation',
      filename,
      purpose: citation.purpose,
      ...(Object.keys(citation.locator).length ? { locator: citation.locator } : {}),
      ...(citation.presentation ? { presentation: citation.presentation } : {}),
      ...(uploadRef ? { upload_ref: uploadRef } : {}),
      mime_type: inferPublishedFileMimeType(filename),
      available: Boolean(uploadRef),
      ...(!uploadRef ? { unavailable_reason: '历史文件未发布' } : {}),
    };
  });
  const byRaw = new Map(parsed.map((citation, index) => [citation.raw, citations[index]]));
  const segments: Array<{ type: 'text'; text: string } | FileCitationContentBlock> = [];
  let cursor = 0;
  for (let index = 0; index < parsed.length; index += 1) {
    const citation = parsed[index]!;
    appendLegacyText(segments, content.slice(cursor, citation.start));
    segments.push(citations[index]!);
    cursor = citation.end;
  }
  appendLegacyText(segments, content.slice(cursor));
  if (parsed.length === 0) {
    segments.splice(0, segments.length);
    const sanitized = replaceCodexFileCitations(content, () => '');
    appendLegacyText(segments, sanitized);
  }
  return {
    citations,
    visibleText: replaceCodexFileCitations(content, (citation) => {
      const block = byRaw.get(citation.raw);
      const locator = formatFileCitationLocator(block?.locator);
      const displayName = block?.presentation?.title || block?.filename || '文件';
      return `${displayName}${locator && locator !== displayName ? `（${locator}）` : ''}`;
    }),
    segments,
  };
}

function FileCitationItem({ citation }: { citation: FileCitationContentBlock }) {
  const { token } = theme.useToken();
  if (citation.presentation?.type === 'visualization') {
    return (
      <div className="disco-message-file-citation is-visualization">
        <VisualizationCitation citation={citation} />
      </div>
    );
  }
  const locator = formatFileCitationLocator(citation.locator);
  const metadata = (
    <Flex
      className="disco-message-file-citation-meta"
      align="center"
      gap={token.marginXXS}
      wrap
      style={{ paddingInline: token.paddingXXS }}
    >
      <span className={`disco-message-file-citation-kind is-${citation.purpose}`}>
        {citation.purpose === 'output' ? '输出文件' : '引用文件'}
      </span>
      {locator && (
        <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
          {locator}
        </Typography.Text>
      )}
    </Flex>
  );

  if (!citation.available || !citation.upload_ref) {
    return (
      <Flex className="disco-message-file-citation" vertical gap={token.marginXXS}>
        <section
          className="disco-message-media-attachment is-unavailable"
          aria-label={`${citation.filename} 已不可用`}
        >
          {citation.mime_type === 'application/pdf' ? <FilePdfOutlined /> : <FileOutlined />}
          <span title={citation.filename}>{citation.filename}</span>
          <small>{citation.unavailable_reason || '文件已不可用'}</small>
        </section>
        {metadata}
      </Flex>
    );
  }

  return (
    <Flex className="disco-message-file-citation" vertical gap={token.marginXXS}>
      <MessageAttachmentItem
        attachment={{
          uploadRef: citation.upload_ref,
          filename: citation.filename,
          mimeType: citation.mime_type || inferPublishedFileMimeType(citation.filename),
          sizeLabel:
            typeof citation.size === 'number' && citation.size >= 0
              ? formatUploadBytes(citation.size)
              : '',
        }}
      />
      {metadata}
    </Flex>
  );
}

export const MessageFileCitations: React.FC<{ citations: FileCitationContentBlock[] }> = ({
  citations,
}) => {
  const { token } = theme.useToken();
  if (citations.length === 0) return null;
  return (
    <Flex vertical gap={token.marginSM} style={{ marginBlock: token.marginXS }}>
      {citations.map((citation, index) => (
        <FileCitationItem
          // biome-ignore lint/suspicious/noArrayIndexKey: Repeated citations retain their existing occurrence keys.
          key={`${citation.upload_ref ?? citation.filename}:${citation.purpose}:${index}`}
          citation={citation}
        />
      ))}
    </Flex>
  );
};

function PhotoThumb({
  item,
  index,
  selected,
  select,
}: {
  item: MessageAttachment;
  index: number;
  selected: boolean;
  select: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const visible = useInViewportOnce(button);
  const { objectUrl, unavailable } = useAuthenticatedUpload(item.uploadRef, {
    enabled: visible || selected,
    variant: 'thumbnail',
  });
  usePhotoEntry(button, {
    key: item.uploadRef,
    name: item.filename,
    thumb: objectUrl ?? undefined,
    selectInline: select,
  });
  useLayoutEffect(() => {
    const el = button.current;
    const rail = el?.parentElement;
    if (!selected || !el || !rail) return;
    // Scroll just the thumbnail strip, never the surrounding transcript.
    const reveal = () => {
      const top = el.offsetTop - rail.scrollTop;
      if (top < 3) rail.scrollTop = el.offsetTop - 3;
      else if (top + el.offsetHeight + 3 > rail.clientHeight)
        rail.scrollTop = el.offsetTop + el.offsetHeight + 3 - rail.clientHeight;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [selected]);
  return (
    <button
      ref={button}
      data-photo=""
      type="button"
      title={item.filename}
      aria-label={`第 ${index + 1} 张，${item.filename}`}
      aria-pressed={selected}
      tabIndex={selected ? 0 : -1}
      onClick={select}
      onKeyDown={(e) => {
        const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'];
        if (!keys.includes(e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const siblings = e.currentTarget.parentElement?.children;
        if (!siblings) return;
        const pos =
          e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? siblings.length - 1
              : index + (e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1);
        const next = siblings.item(pos);
        if (next instanceof HTMLButtonElement) {
          next.focus({ preventScroll: true });
          next.click();
        }
      }}
    >
      {objectUrl ? (
        <img src={objectUrl} alt="" draggable={false} />
      ) : unavailable ? (
        <FileImageOutlined />
      ) : null}
    </button>
  );
}

function MessageGallery({ images }: { images: MessageAttachment[] }) {
  const [choice, setChoice] = useState<string>();
  const [aspect, setAspect] = useState<{ ref: string; ratio: number }>();
  const current = images.find((image) => image.uploadRef === choice) ?? images[0]!;
  const ratio = aspect?.ref === current.uploadRef ? aspect.ratio : 1;
  const width = ratio >= 2 ? '100%' : ratio >= 1.01 ? '30rem' : '25rem';
  return (
    <div
      className="disco-message-gallery"
      style={{ '--photo-width': width, '--photo-ratio': ratio } as React.CSSProperties}
    >
      <MessageAttachmentItem
        attachment={current}
        gallery={images.length > 1}
        onAspectRatio={(ratio) => setAspect({ ref: current.uploadRef, ratio })}
      />
      {images.length > 1 && (
        <div className="disco-photo-rail">
          <div
            className="disco-photo-strip"
            role="toolbar"
            aria-orientation="vertical"
            aria-label="切换图片"
          >
            {images.map((item, i) => (
              <PhotoThumb
                key={item.uploadRef}
                item={item}
                index={i}
                selected={item === current}
                select={() => setChoice(item.uploadRef)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export const MessageAttachments: React.FC<{
  attachments: MessageAttachment[];
  assistant?: boolean;
}> = ({ attachments, assistant = false }) => {
  const studio = useContext(WidgetStudioContext);
  const images = useMemo(
    () =>
      attachments.filter((attachment) => attachment.mimeType.toLowerCase().startsWith('image/')),
    [attachments]
  );
  const files = useMemo(
    () =>
      attachments.filter((attachment) => !attachment.mimeType.toLowerCase().startsWith('image/')),
    [attachments]
  );

  if (attachments.length === 0) return null;
  const proposals = studio && assistant && images.length === 4;
  return (
    <div className="disco-message-attachments">
      {assistant && images.length > 0 && !proposals ? (
        <MessageGallery key={images[0]!.uploadRef} images={images} />
      ) : (
        images.length > 0 && (
          <div className="disco-message-image-grid">
            {images.map((attachment, index) =>
              proposals ? (
                <div key={attachment.uploadRef} className="disco-image-option">
                  <div className="studio-image-letter">{String.fromCharCode(65 + index)}</div>
                  <MessageAttachmentItem attachment={attachment} />
                </div>
              ) : (
                <MessageAttachmentItem key={attachment.uploadRef} attachment={attachment} />
              )
            )}
          </div>
        )
      )}
      {files.map((attachment) => (
        <MessageAttachmentItem key={attachment.uploadRef} attachment={attachment} />
      ))}
    </div>
  );
};
