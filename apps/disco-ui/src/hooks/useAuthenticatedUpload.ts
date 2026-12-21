import { useCallback, useEffect, useRef, useState } from 'react';
import { getDaemonUrl } from '../config/daemon';
import { authenticatedFetch } from '../utils/authenticatedFetch';
import { getCurrentUserIdFromJwt } from '../utils/authHeaders';
import { type ImageTransfer, readImageBlob } from '../utils/imageTransfer';
import { dropView, readView, viewScope, writeView } from '../utils/viewCache';

type UploadVariant = 'content' | 'thumbnail';

interface LoadedUpload {
  objectUrl: string;
  blob: Blob;
  mimeType: string;
  size: number;
}

interface UploadCacheEntry {
  loaded?: LoadedUpload;
  promise?: Promise<LoadedUpload>;
  controller?: AbortController;
  failedAt?: number;
  readers?: Set<(value: ImageTransfer) => void>;
  keepAlive?: boolean;
}

const uploadCache = new Map<string, UploadCacheEntry>();
const FAILURE_RETRY_MS = 15_000;

function cacheKey(uploadRef: string, variant: UploadVariant): string {
  return `${getCurrentUserIdFromJwt() ?? 'anonymous'}:${uploadRef}:${variant}`;
}

async function loadUpload(
  uploadRef: string,
  variant: UploadVariant,
  retry: boolean,
  reader?: (value: ImageTransfer) => void
): Promise<LoadedUpload> {
  if (!uploadRef) throw new Error('Upload is unavailable');
  const key = cacheKey(uploadRef, variant);
  const cached = uploadCache.get(key);
  if (cached?.loaded) return cached.loaded;
  if (cached?.promise) {
    if (reader) cached.readers?.add(reader);
    else cached.keepAlive = true;
    return cached.promise;
  }
  if (!retry && cached?.failedAt && Date.now() - cached.failedAt < FAILURE_RETRY_MS) {
    throw new Error('Upload is temporarily unavailable');
  }
  const entry: UploadCacheEntry = cached ?? {};
  const controller = new AbortController();
  entry.controller = controller;
  entry.readers = new Set(reader ? [reader] : []);
  entry.keepAlive = !reader;
  uploadCache.set(key, entry);
  const scope = viewScope();
  const storedKey = 'upload:' + key;
  const checkOwner = () => {
    if (
      viewScope() !== scope ||
      uploadCache.get(key) !== entry ||
      key !== cacheKey(uploadRef, variant)
    ) {
      throw new Error('Upload account changed');
    }
  };
  let fromCache = false;
  const reload = retry && !!cached?.failedAt;
  const fetchBlob = async () => {
    const cached = reload ? undefined : await readView<Blob>(storedKey);
    checkOwner();
    if (cached instanceof Blob && cached.size > 0) {
      fromCache = true;
      return cached;
    }
    const response = await authenticatedFetch(
      `${getDaemonUrl().replace(/\/$/, '')}/uploads/${encodeURIComponent(uploadRef)}/${variant}`,
      { cache: reload ? 'reload' : 'force-cache', signal: controller.signal },
      { daemonUrl: getDaemonUrl() }
    );
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await readImageBlob(
      response,
      reader
        ? (progress) => {
            for (const notify of entry.readers ?? []) notify(progress);
          }
        : undefined
    );
    checkOwner();
    return blob;
  };
  const promise = fetchBlob()
    .then(async (blob) => {
      checkOwner();
      const objectUrl = URL.createObjectURL(blob);
      const isRaster = /^image\/(?:png|jpeg|webp|avif|gif)$/i.test(blob.type);
      if (isRaster) {
        try {
          const candidate = new window.Image();
          candidate.src = objectUrl;
          await candidate.decode?.();
          checkOwner();
        } catch (error) {
          URL.revokeObjectURL(objectUrl);
          if (viewScope() === scope && uploadCache.get(key) === entry) void dropView(storedKey);
          throw error;
        }
        if (blob.size && !fromCache) void writeView(storedKey, blob);
      }
      const loaded = {
        objectUrl,
        blob,
        mimeType: blob.type || 'application/octet-stream',
        size: blob.size,
      };
      entry.loaded = loaded;
      entry.failedAt = undefined;
      return loaded;
    })
    .catch((error) => {
      entry.failedAt = Date.now();
      throw error;
    })
    .finally(() => {
      entry.readers = undefined;
      entry.promise = undefined;
      entry.controller = undefined;
    });
  entry.promise = promise;
  return promise;
}

export function clearAuthenticatedUploadCache(): void {
  for (const entry of uploadCache.values()) {
    entry.controller?.abort();
    if (entry.loaded) URL.revokeObjectURL(entry.loaded.objectUrl);
  }
  uploadCache.clear();
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', clearAuthenticatedUploadCache);
}

/** Original bytes are opt-in. Only visible thumbnails opt into automatic loading. */
export function useAuthenticatedUpload(
  uploadRef: string,
  { variant = 'content', enabled = false }: { variant?: UploadVariant; enabled?: boolean } = {}
) {
  const key = cacheKey(uploadRef, variant);
  const mounted = useRef(false);
  const generation = useRef(0);
  const [state, setState] = useState<{
    key: string;
    progress?: ImageTransfer;
    loaded?: LoadedUpload;
    loading: boolean;
    unavailable: boolean;
  }>({ key, loaded: uploadCache.get(key)?.loaded, loading: false, unavailable: false });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const track = useCallback(
    (progress: ImageTransfer) => {
      setState((prev) => (prev.key === key && prev.loading ? { ...prev, progress } : prev));
    },
    [key]
  );
  const request = useCallback(
    async (retry: boolean) => {
      const current = ++generation.current;
      setState({ key, loaded: uploadCache.get(key)?.loaded, loading: true, unavailable: false });
      try {
        const loaded = await loadUpload(
          uploadRef,
          variant,
          retry,
          enabled && variant === 'content' ? track : undefined
        );
        if (mounted.current && generation.current === current)
          setState({ key, loaded, loading: false, unavailable: false });
        return loaded;
      } catch (error) {
        if (mounted.current && generation.current === current)
          setState({ key, loading: false, unavailable: true });
        throw error;
      }
    },
    [key, uploadRef, variant, enabled, track]
  );

  useEffect(() => {
    if (!enabled || !uploadRef) return;
    void request(false).catch(() => {});
    return () => {
      generation.current++;
      const entry = uploadCache.get(key);
      if (entry?.readers?.delete(track) && !entry.readers.size && !entry.keepAlive) {
        // A second viewer or a concurrent download may still need this request.
        uploadCache.delete(key);
        entry.controller?.abort();
      }
    };
  }, [enabled, key, request, uploadRef, track]);

  const loaded = state.key === key ? state.loaded : uploadCache.get(key)?.loaded;
  const load = useCallback(() => request(true), [request]);
  return {
    progress: state.key === key ? state.progress : undefined,
    objectUrl: loaded?.objectUrl ?? null,
    blob: loaded?.blob ?? null,
    mimeType: loaded?.mimeType ?? null,
    size: loaded?.size ?? null,
    loading: state.key === key && state.loading,
    unavailable: state.key === key && state.unavailable,
    load,
  };
}
