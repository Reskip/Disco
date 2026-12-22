import type { VoiceReviewRequest } from '@disco/core/types';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceReviewGate, VoiceReviewInbox } from './VoiceReviewAccess';
import { voiceApi } from './voiceApi';

const request: VoiceReviewRequest = {
  id: 'request-1',
  scope: 'entry',
  requestedBy: 'alice',
  createdAt: '2026-11-01T06:00:00Z',
  status: 'pending',
  myDecision: null,
  canApprove: true,
  decisions: [
    { userId: 'alice', name: 'ALICE', approved: null },
    { userId: 'bob', name: 'BOB', approved: null },
  ],
};
beforeEach(() => {
  vi.spyOn(voiceApi, 'checkReviewAccess').mockResolvedValue({ approved: false });
  vi.spyOn(voiceApi, 'reviewAccess').mockResolvedValue({ items: [] });
  vi.spyOn(voiceApi, 'requestReviewAccess').mockResolvedValue(request);
  vi.spyOn(voiceApi, 'decideReviewAccess').mockResolvedValue(request);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('two-person recording consent', () => {
  it('does not mount words or audio before approval, and requesting alone does not grant consent', async () => {
    render(
      <VoiceReviewGate activationKey="a" onClose={() => undefined}>
        <div>原话和播放器</div>
      </VoiceReviewGate>
    );
    fireEvent.click(await screen.findByRole('button', { name: '申请回看' }));
    expect(voiceApi.requestReviewAccess).toHaveBeenCalledWith();
    expect(screen.queryByText('原话和播放器')).not.toBeInTheDocument();
    expect(voiceApi.decideReviewAccess).not.toHaveBeenCalled();
  });
  it('keeps content locked after one person consents, and unlocks only from the authoritative server check', async () => {
    vi.mocked(voiceApi.reviewAccess).mockResolvedValue({ items: [request] });
    render(
      <VoiceReviewGate activationKey="a" onClose={() => undefined}>
        <div>原话和播放器</div>
      </VoiceReviewGate>
    );
    fireEvent.click(await screen.findByRole('button', { name: '同意回看' }));
    await waitFor(() =>
      expect(voiceApi.decideReviewAccess).toHaveBeenCalledWith('request-1', true)
    );
    expect(screen.queryByText('原话和播放器')).not.toBeInTheDocument();
    await waitFor(() => expect(voiceApi.checkReviewAccess).toHaveBeenCalledTimes(2));
    vi.mocked(voiceApi.checkReviewAccess).mockResolvedValue({ approved: true });
    expect(await screen.findByText('原话和播放器', {}, { timeout: 7000 })).toBeInTheDocument();
  });
  it('never reuses the previous selection authorization while another selection is loading', async () => {
    vi.mocked(voiceApi.checkReviewAccess).mockResolvedValue({ approved: true });
    const view = render(
      <VoiceReviewGate activationKey="a" onClose={() => undefined}>
        <div>私密内容</div>
      </VoiceReviewGate>
    );
    expect(await screen.findByText('私密内容')).toBeInTheDocument();
    vi.mocked(voiceApi.checkReviewAccess).mockImplementation(() => new Promise(() => undefined));
    view.rerender(
      <VoiceReviewGate activationKey="b" onClose={() => undefined}>
        <div>私密内容</div>
      </VoiceReviewGate>
    );
    expect(screen.queryByText('私密内容')).not.toBeInTheDocument();
  });
  it('offers revoke for an approved request and sends only the explicit current-user decision', async () => {
    vi.mocked(voiceApi.reviewAccess).mockResolvedValue({
      items: [
        {
          ...request,
          status: 'approved',
          myDecision: true,
          decisions: request.decisions.map((item) => ({ ...item, approved: true })),
        },
      ],
    });
    render(<VoiceReviewInbox open onClose={() => undefined} />);
    fireEvent.click(await screen.findByRole('button', { name: '结束回看' }));
    await waitFor(() =>
      expect(voiceApi.decideReviewAccess).toHaveBeenCalledWith('request-1', false)
    );
  });
  it('fails closed on a check error and offers no transcript or automatic request', async () => {
    vi.mocked(voiceApi.checkReviewAccess).mockRejectedValue(new Error('服务暂时不可用'));
    render(
      <VoiceReviewGate activationKey="a" onClose={() => undefined}>
        <div>私密内容</div>
      </VoiceReviewGate>
    );
    expect(await screen.findByText('服务暂时不可用')).toBeInTheDocument();
    expect(screen.queryByText('私密内容')).not.toBeInTheDocument();
    expect(voiceApi.requestReviewAccess).not.toHaveBeenCalled();
  });
});
