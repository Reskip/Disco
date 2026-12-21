import { describe, expect, it, vi } from 'vitest';
import { readImageBlob } from './imageTransfer';

function photo(headers: Record<string, string>) {
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2]));
      controller.enqueue(new Uint8Array([3, 4, 5]));
      controller.close();
    },
  });
  return new Response(stream, { headers: { 'content-type': 'image/png', ...headers } });
}

describe('image transfers', () => {
  it('counts bytes and preserves the image type', async () => {
    const progress = vi.fn();
    const blob = await readImageBlob(photo({ 'content-length': '5' }), progress);
    expect([blob.type, blob.size]).toEqual(['image/png', 5]);
    expect(progress).toHaveBeenNthCalledWith(1, { received: 2, total: 5 });
    expect(progress).toHaveBeenLastCalledWith({ received: 5, total: 5 });
  });

  it('never reports a false total for compressed or streaming content', async () => {
    for (const headers of [{}, { 'content-encoding': 'gzip', 'content-length': '10' }]) {
      const progress = vi.fn();
      await readImageBlob(photo(headers as Record<string, string>), progress);
      expect(progress.mock.calls.every(([value]) => value.total === undefined)).toBe(true);
      expect(progress.mock.calls.at(-1)?.[0].received).toBe(5);
    }
  });

  it('rejects incomplete bodies so the user can retry', async () => {
    await expect(readImageBlob(photo({ 'content-length': '6' }), vi.fn())).rejects.toThrow('中断');
  });
});
