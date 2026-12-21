export type ImageTransfer = { received: number; total?: number };

// Content-Length is the encoded size. A fetch reader returns decoded bytes.
export async function readImageBlob(response: Response, progress?: (value: ImageTransfer) => void) {
  if (!progress || !response.body?.getReader) return response.blob();
  const encoding = response.headers.get('content-encoding');
  const length = Number(response.headers.get('content-length'));
  const hasLength =
    (!encoding || encoding === 'identity') && Number.isSafeInteger(length) && length > 0;
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let received = 0;
  let last = -Infinity;
  let reported = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value as Uint8Array<ArrayBuffer>);
      received += value.byteLength;
      const now = performance.now();
      if (now - last >= 90 || received === length) {
        last = now;
        reported = received;
        progress({ received, total: hasLength && received <= length ? length : undefined });
      }
    }
    if (!received) throw new Error('图片为空');
    if (hasLength && received < length) throw new Error('图片下载中断');
    if (reported !== received) progress({ received });
    return new Blob(chunks, { type: response.headers.get('content-type') ?? '' });
  } finally {
    reader.releaseLock();
  }
}
