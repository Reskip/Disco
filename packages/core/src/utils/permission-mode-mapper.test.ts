import { describe, expect, it } from 'vitest';
import {
  getDefaultCodexPermissionConfig,
  mapPermissionMode,
  mapToCodexPermissionConfig,
} from './permission-mode-mapper';

describe('mapPermissionMode', () => {
  describe('Codex', () => {
    it('passes through native Codex modes unchanged', () => {
      expect(mapPermissionMode('ask', 'codex')).toBe('ask');
      expect(mapPermissionMode('auto', 'codex')).toBe('auto');
      expect(mapPermissionMode('on-failure', 'codex')).toBe('on-failure');
      expect(mapPermissionMode('allow-all', 'codex')).toBe('allow-all');
    });

    it('maps Claude modes to Codex equivalents', () => {
      expect(mapPermissionMode('default', 'codex')).toBe('ask');
      expect(mapPermissionMode('acceptEdits', 'codex')).toBe('auto');
      expect(mapPermissionMode('bypassPermissions', 'codex')).toBe('allow-all');
      expect(mapPermissionMode('dontAsk', 'codex')).toBe('allow-all');
      expect(mapPermissionMode('plan', 'codex')).toBe('ask');
    });

    it('maps Gemini modes to Codex equivalents', () => {
      expect(mapPermissionMode('autoEdit', 'codex')).toBe('auto');
      expect(mapPermissionMode('yolo', 'codex')).toBe('allow-all');
    });
  });
});

describe('mapToCodexPermissionConfig', () => {
  it('maps ask mode to read-only + untrusted + network off', () => {
    expect(mapToCodexPermissionConfig('ask')).toEqual({
      sandboxMode: 'read-only',
      approvalPolicy: 'untrusted',
      networkAccess: false,
    });
  });

  it('maps auto mode to workspace-write + on-request + network off', () => {
    expect(mapToCodexPermissionConfig('auto')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      networkAccess: false,
    });
  });

  it('maps on-failure mode to workspace-write + on-failure + network off', () => {
    expect(mapToCodexPermissionConfig('on-failure')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-failure',
      networkAccess: false,
    });
  });

  it('maps allow-all mode to workspace-write + never + network on', () => {
    // The only "sandbox is the defense" mode that gets network on by default.
    expect(mapToCodexPermissionConfig('allow-all')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
      networkAccess: true,
    });
  });

  it('maps Claude modes through conversion', () => {
    expect(mapToCodexPermissionConfig('default')).toEqual({
      sandboxMode: 'read-only',
      approvalPolicy: 'untrusted',
      networkAccess: false,
    });
    expect(mapToCodexPermissionConfig('acceptEdits')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      networkAccess: false,
    });
    expect(mapToCodexPermissionConfig('bypassPermissions')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
      networkAccess: true,
    });
  });

  it('maps Gemini modes through conversion', () => {
    expect(mapToCodexPermissionConfig('autoEdit')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'on-request',
      networkAccess: false,
    });
    expect(mapToCodexPermissionConfig('yolo')).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
      networkAccess: true,
    });
  });
});

describe('getDefaultCodexPermissionConfig', () => {
  it('returns the codex sub-config for the system default mode', () => {
    // System default is currently 'allow-all' — should track that source of truth.
    expect(getDefaultCodexPermissionConfig()).toEqual({
      sandboxMode: 'workspace-write',
      approvalPolicy: 'never',
      networkAccess: true,
    });
  });
});
