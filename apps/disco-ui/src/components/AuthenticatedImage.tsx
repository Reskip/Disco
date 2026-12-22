import { FileImageOutlined } from '@ant-design/icons';
import { Button, Image, Spin, theme } from 'antd';
import { useRef } from 'react';
import { useAuthenticatedUpload } from '../hooks/useAuthenticatedUpload';
import { useInViewportOnce } from '../hooks/useInViewportOnce';
import { usePhotoGroup, usePhotoPreview } from './PhotoViewer';

/** Every conversation image uses a derivative; opening its preview opts into the original. */
interface AuthenticatedImageProps {
  uploadRef: string;
  filename: string;
  className?: string;
  gallery?: boolean;
  onAspectRatio?: (ratio: number) => void;
}

export function AuthenticatedImage(props: AuthenticatedImageProps) {
  return <ThumbnailImage key={props.gallery ? 'main' : props.uploadRef} {...props} />;
}

function ThumbnailImage({
  uploadRef,
  filename,
  className,
  gallery,
  onAspectRatio,
}: AuthenticatedImageProps) {
  const { token } = theme.useToken();
  const target = useRef<HTMLSpanElement>(null);
  const visible = useInViewportOnce(target, '0px');
  const thumbnail = useAuthenticatedUpload(uploadRef, { variant: 'thumbnail', enabled: visible });
  const group = usePhotoGroup(target, {
    key: uploadRef,
    name: filename,
    thumb: thumbnail.objectUrl ?? undefined,
  });
  const original = useAuthenticatedUpload(group.active.key, { enabled: group.open });
  const preview = usePhotoPreview(group, {
    url: original.objectUrl,
    failed: original.unavailable,
    progress: original.progress,
    retry: () => void original.load().catch(() => {}),
  });

  const open = () => preview.onOpenChange?.(true);
  const placeholder = (
    <Button
      type="text"
      icon={thumbnail.loading ? <Spin size="small" /> : <FileImageOutlined />}
      onClick={open}
      aria-label={`查看原图 ${filename}`}
      style={{ minHeight: token.controlHeightLG * 3, maxWidth: '100%', whiteSpace: 'normal' }}
    >
      {thumbnail.unavailable ? '预览图不可用，点击查看原图' : filename}
    </Button>
  );

  return (
    <span
      ref={target}
      data-photo={gallery ? undefined : ''}
      onLoadCapture={(event) => {
        // The Ant preview lives in a portal. Only measure the inline image.
        const img = event.target;
        if (
          img instanceof HTMLImageElement &&
          event.currentTarget.contains(img) &&
          img.naturalHeight
        )
          onAspectRatio?.(img.naturalWidth / img.naturalHeight);
      }}
      style={{
        display: onAspectRatio ? 'block' : 'inline-block',
        maxWidth: '100%',
        width: '100%',
        height: onAspectRatio ? 'auto' : '100%',
      }}
    >
      {!thumbnail.objectUrl && placeholder}
      <Image
        src={thumbnail.objectUrl ?? undefined}
        alt={group.open ? group.active.name : filename}
        tabIndex={thumbnail.objectUrl ? 0 : -1}
        className={className}
        style={thumbnail.objectUrl ? { cursor: 'zoom-in' } : { display: 'none' }}
        styles={{ root: thumbnail.objectUrl ? { maxWidth: '100%' } : { display: 'none' } }}
        preview={preview}
      />
    </span>
  );
}
